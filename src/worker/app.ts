import { Hono } from "hono";
import type { Role } from "../shared/schema";
import { type AppEnv, type Ctx } from "./lib/context";
import { AppError, fromUnknown, problem } from "./lib/errors";
import { withDbSession } from "./lib/db";
import { loadSession } from "./lib/session";
import { auth } from "./routes/auth";
import { authMethods } from "./routes/auth-methods";
import { crm } from "./routes/crm";
import { openApiDocument, phase2 } from "./routes/phase2";
import { intel } from "./routes/intel";
import { data } from "./routes/data";
import { account, privacy } from "./routes/privacy";
import { importer } from "./routes/importer";
import { reports } from "./routes/reports";
import { quotes } from "./routes/quotes";
import { directory } from "./routes/directory";
import { warehouse } from "./routes/warehouse";
import { mcp } from "./routes/mcp";
import { sha256 } from "./lib/util";
import { workspaceAdmin, workspaces } from "./routes/workspaces";
import { publicRoutes } from "./routes/public";
import { ssoAdmin, ssoAuth } from "./routes/sso";
import { workspaceExtras } from "./routes/workspace-extras";
import { clientErrors } from "./routes/client-errors";

export const app = new Hono<AppEnv>().basePath("/api");

const PUBLIC = new Set([
  "/api/config", "/api/auth/session", "/api/auth/magic-link", "/api/auth/verify", "/api/auth/verify-code", "/api/health", "/api/openapi.json",
  "/api/auth/passkeys/login/options", "/api/auth/passkeys/login/verify", "/api/digest/unsubscribe", "/api/client-errors",
]);
/** Token-authenticated endpoints that mail providers or embedded web forms POST to: no cookies involved, so no CSRF risk. */
const CSRF_EXEMPT = new Set(["/api/digest/unsubscribe"]);
const isCsrfExempt = (path: string) =>
  CSRF_EXEMPT.has(path) ||
  /^\/api\/public\/forms\/[0-9A-HJKMNP-TV-Z]{26}\/[A-Za-z0-9_-]{16,120}\/submit$/.test(path) ||
  /^\/api\/public\/unsubscribe\/[0-9A-HJKMNP-TV-Z]{26}\/[A-Za-z0-9_-]{16,120}$/.test(path) ||
  // The identity provider posts the signed SAML response cross-site; the signature and the
  // single-use request id are its proof, not a cookie.
  /^\/api\/auth\/sso\/[0-9A-HJKMNP-TV-Z]{26}\/acs$/.test(path);
const isPublic = (path: string) =>
  PUBLIC.has(path) ||
  path.startsWith("/api/public/") ||
  /^\/api\/auth\/oauth\/[a-z]+\/(start|callback)$/.test(path) ||
  path === "/api/auth/sso/start" ||
  /^\/api\/auth\/sso\/[0-9A-HJKMNP-TV-Z]{26}\/(acs|metadata)$/.test(path);
const WORKSPACE_PATH = /^\/api\/w\/([0-9A-HJKMNP-TV-Z]{26})(?:\/|$)/;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Request id, timing, security headers, metrics.
app.use("*", async (c, next) => {
  const start = Date.now();
  const requestId = c.req.header("cf-ray") ?? crypto.randomUUID();
  c.set("requestId", requestId);
  await next();
  if (c.res.status === 101) return; // WebSocket upgrade responses are immutable.
  const h = c.res.headers;
  h.set("x-request-id", requestId);
  if (!h.has("cache-control")) h.set("cache-control", "no-store");
  h.set("x-content-type-options", "nosniff");
  h.set("referrer-policy", "strict-origin-when-cross-origin");
  h.set("x-frame-options", "DENY");
  // Routes that serve a document (quote preview) set their own, still script-free, policy.
  if (!h.has("content-security-policy")) h.set("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
  h.set("strict-transport-security", "max-age=63072000; includeSubDomains; preload");
  try {
    c.env.METRICS?.writeDataPoint({
      blobs: [c.req.method, c.req.routePath, c.get("membership")?.workspace_id ?? ""],
      doubles: [c.res.status, Date.now() - start],
      indexes: [c.get("membership")?.workspace_id ?? "none"],
    });
  } catch {
    // Metrics must never break a request.
  }
});

// Per-IP ceiling on everything, before any database work. The zone's plan allows a single
// edge rate-limit rule (used for sign-in), so the general cap lives here: an abusive
// client is turned away after one cheap counter check instead of a session lookup.
app.use("*", async (c, next) => {
  const ip = c.req.header("cf-connecting-ip");
  if (ip && c.env.RL_IP && !(await c.env.RL_IP.limit({ key: ip })).success) {
    throw new AppError("rate_limited", "Too many requests from this network. Wait a minute and try again.");
  }
  await next();
});

// One D1 session per request (read replicas, with read-your-own-writes per browser).
app.use("*", (c, next) => withDbSession(c, next, !c.req.header("authorization")?.startsWith("Bearer ")));

// CSRF: state-changing requests must come from our own origin.
app.use("*", async (c, next) => {
  // Bearer-token requests carry no ambient credentials, so CSRF doesn't apply.
  if (!SAFE_METHODS.has(c.req.method) && !c.req.header("authorization")?.startsWith("Bearer ") && !isCsrfExempt(c.req.path)) {
    const allowed = new Set([new URL(c.env.APP_URL).origin, new URL(c.req.url).origin]);
    const origin = c.req.header("origin");
    const site = c.req.header("sec-fetch-site");
    if ((origin && !allowed.has(origin)) || (!origin && site !== "same-origin")) {
      throw new AppError("forbidden", "Cross-site request blocked");
    }
  }
  await next();
});

app.get("/health", (c) => c.json({ ok: true }));
app.get("/openapi.json", (c) => {
  c.header("cache-control", "public, max-age=300");
  return c.json(openApiDocument(c.env.APP_URL));
});

// Authentication for everything except the public endpoints.
app.use("*", async (c, next) => {
  const authz = c.req.header("authorization");
  if (authz?.startsWith("Bearer ")) {
    await authenticateApiKey(c, authz.slice(7).trim());
    return next();
  }
  const wid = WORKSPACE_PATH.exec(c.req.path)?.[1];
  const session = await loadSession(c, wid);
  if (session) {
    c.set("user", session.user);
    c.set("sessionHash", session.hash);
    if (session.membership !== undefined) c.set("preloadedMembership", session.membership);
    const rl = await c.env.RL_API.limit({ key: `user:${session.user.id}` });
    if (!rl.success) throw new AppError("rate_limited", "Too many requests. Slow down a little.");
  } else if (!isPublic(c.req.path)) {
    throw new AppError("unauthorized", "Please sign in");
  }
  await next();
});

app.route("/public", publicRoutes);
app.route("/", clientErrors);
app.route("/", auth);
app.route("/", authMethods);
app.route("/", ssoAuth);
app.route("/", workspaces);
app.route("/", account);

// Workspace membership check for every tenant route.
app.use("/w/:wid/*", async (c, next) => {
  await loadMembership(c, c.req.param("wid"));
  await next();
});
app.use("/w/:wid", async (c, next) => {
  await loadMembership(c, c.req.param("wid"));
  await next();
});
app.route("/w/:wid", workspaceAdmin);
app.route("/w/:wid", phase2);
app.route("/w/:wid/mcp", mcp);
app.route("/w/:wid", intel);
app.route("/w/:wid", ssoAdmin);
app.route("/w/:wid", data);
app.route("/w/:wid", privacy);
app.route("/w/:wid", importer);
app.route("/w/:wid", reports);
app.route("/w/:wid", quotes);
app.route("/w/:wid", directory);
app.route("/w/:wid", warehouse);
app.route("/w/:wid", workspaceExtras);
app.route("/w/:wid", crm);

app.notFound(() => problem(new AppError("not_found", "Not found")));

app.onError((err, c) => {
  const known = fromUnknown(err);
  if (known) return problem(known);
  console.error(JSON.stringify({ level: "error", request_id: c.get("requestId"), path: c.req.path, error: String(err), stack: (err as Error)?.stack }));
  return c.json(
    { type: "about:blank", title: "internal_error", status: 500, detail: "Something went wrong. Please try again.", request_id: c.get("requestId") },
    500,
  );
});

/** API keys are bound to one workspace and may only call its /api/w/:wid routes. */
async function authenticateApiKey(c: Ctx, key: string) {
  if (!/^crm_[A-Za-z0-9_-]{20,80}$/.test(key)) throw new AppError("unauthorized", "Invalid API key");
  const row = await c.env.DB.prepare(
    `SELECT k.id, k.workspace_id, k.name, k.role, k.last_used_at, w.name AS workspace_name, w.inbound_alias
     FROM api_keys k JOIN workspaces w ON w.id = k.workspace_id
     -- A key stops working when whoever made it is no longer an admin of the workspace.
     JOIN memberships m ON m.workspace_id = k.workspace_id AND m.user_id = k.created_by AND m.role IN ('owner', 'admin')
     WHERE k.key_hash = ? AND k.revoked_at IS NULL`,
  )
    .bind(await sha256(key))
    .first<{ id: string; workspace_id: string; name: string; role: "member" | "viewer"; last_used_at: number | null; workspace_name: string; inbound_alias: string }>();
  if (!row) throw new AppError("unauthorized", "Invalid API key");
  if (!c.req.path.startsWith(`/api/w/${row.workspace_id}`)) throw new AppError("forbidden", "This API key can only access its own workspace");
  const rl = await c.env.RL_API.limit({ key: `key:${row.id}` });
  if (!rl.success) throw new AppError("rate_limited", "Too many requests. Slow down a little.");
  c.set("apiKey", { id: row.id, workspace_id: row.workspace_id, role: row.role, workspace_name: row.workspace_name, inbound_alias: row.inbound_alias });
  c.set("user", { id: `apikey:${row.id}`, email: "", name: row.name });
  if (!row.last_used_at || Date.now() - row.last_used_at > 60_000) {
    c.executionCtx.waitUntil(c.env.DB.prepare(`UPDATE api_keys SET last_used_at = ? WHERE id = ?`).bind(Date.now(), row.id).run());
  }
}

async function loadMembership(c: Ctx, wid: string | undefined) {
  if (!wid || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(wid)) throw new AppError("not_found", "Workspace not found");
  const key = c.get("apiKey");
  if (key) {
    // The key lookup already joined its workspace.
    if (key.workspace_id !== wid) throw new AppError("not_found", "Workspace not found");
    c.set("membership", { workspace_id: wid, workspace_name: key.workspace_name, inbound_alias: key.inbound_alias, role: key.role });
    return;
  }
  // Normally already read together with the session (one query per request).
  const pre = c.get("preloadedMembership");
  const m =
    pre !== undefined && (pre === null || pre.workspace_id === wid)
      ? pre
      : await c.env.DB.prepare(
          `SELECT w.id AS workspace_id, w.name AS workspace_name, w.inbound_alias, m.role
           FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.workspace_id = ? AND m.user_id = ?`,
        )
          .bind(wid, c.get("user").id)
          .first<{ workspace_id: string; workspace_name: string; inbound_alias: string; role: Role }>();
  // Same answer for "doesn't exist" and "not yours" so ids can't be probed.
  if (!m) throw new AppError("not_found", "Workspace not found");
  c.set("membership", m);
}
