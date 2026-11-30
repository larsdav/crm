import { Hono } from "hono";
import type { Role } from "../shared/schema";
import { type AppEnv, type Ctx } from "./lib/context";
import { AppError, fromUnknown, problem } from "./lib/errors";
import { loadSession } from "./lib/session";
import { auth } from "./routes/auth";
import { crm } from "./routes/crm";
import { workspaceAdmin, workspaces } from "./routes/workspaces";

export const app = new Hono<AppEnv>().basePath("/api");

const PUBLIC = new Set(["/api/config", "/api/auth/magic-link", "/api/auth/verify", "/api/health"]);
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
  h.set("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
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

// CSRF: state-changing requests must come from our own origin.
app.use("*", async (c, next) => {
  if (!SAFE_METHODS.has(c.req.method)) {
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

// Authentication for everything except the public endpoints.
app.use("*", async (c, next) => {
  const session = await loadSession(c);
  if (session) {
    c.set("user", session.user);
    c.set("sessionHash", session.hash);
    const rl = await c.env.RL_API.limit({ key: `user:${session.user.id}` });
    if (!rl.success) throw new AppError("rate_limited", "Too many requests. Slow down a little.");
  } else if (!PUBLIC.has(c.req.path)) {
    throw new AppError("unauthorized", "Please sign in");
  }
  await next();
});

app.route("/", auth);
app.route("/", workspaces);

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

async function loadMembership(c: Ctx, wid: string | undefined) {
  if (!wid || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(wid)) throw new AppError("not_found", "Workspace not found");
  const m = await c.env.DB.prepare(
    `SELECT w.id AS workspace_id, w.name AS workspace_name, w.inbound_alias, m.role
     FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.workspace_id = ? AND m.user_id = ?`,
  )
    .bind(wid, c.get("user").id)
    .first<{ workspace_id: string; workspace_name: string; inbound_alias: string; role: Role }>();
  // Same answer for "doesn't exist" and "not yours" so ids can't be probed.
  if (!m) throw new AppError("not_found", "Workspace not found");
  c.set("membership", m);
}
