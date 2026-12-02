/**
 * SAML single sign-on (Okta, Microsoft Entra ID, Google Workspace, OneLogin, JumpCloud...).
 *
 * One connection per workspace. Its safety rests on four checks:
 *  1. The email domain is proven with a DNS TXT record before SAML can sign anyone in, and only
 *     one workspace can hold a verified domain (otherwise any admin could point their own IdP at
 *     "ceo@victim.com"). Free mail domains are refused.
 *  2. Only SP-initiated sign-in: every response must answer a request we just made (InResponseTo,
 *     single use, ten minutes). node-saml checks the XML signature against the IdP certificate,
 *     the audience, the destination and the validity window.
 *  3. The asserted email must be at the verified domain.
 *  4. "Require SSO" can only be turned on after a successful SSO sign-in, so a misconfigured IdP
 *     can't lock everyone out.
 */
import { type CacheItem, type CacheProvider, SAML, ValidateInResponseTo } from "@node-saml/node-saml";
import { Hono } from "hono";
import { z } from "zod";
import { type AppEnv, type Ctx, jsonBody, parse, requireRole, workspaceStub } from "../lib/context";
import { AppError } from "../lib/errors";
import { safeNextPath } from "../lib/net";
import { createSession } from "../lib/session";
import { randomToken, ulid } from "../lib/util";

const FREEMAIL = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "icloud.com", "me.com",
  "aol.com", "proton.me", "protonmail.com", "pm.me", "gmx.com", "yandex.com", "mail.com", "fastmail.com", "hey.com", "zoho.com",
]);
const REQUEST_TTL = 10 * 60 * 1000;

interface Connection {
  id: string;
  workspace_id: string;
  domain: string;
  idp_entity_id: string;
  idp_sso_url: string;
  idp_cert: string;
  verify_token: string;
  verified_at: number | null;
  enforce: number;
  auto_join_role: "member" | "viewer" | null;
  last_success_at: number | null;
}

/** What the IdP admin enters for this connection. */
export const spEntityId = (env: Env, id: string) => `${env.APP_URL}/api/auth/sso/${id}`;
export const acsUrl = (env: Env, id: string) => `${env.APP_URL}/api/auth/sso/${id}/acs`;
const txtName = (domain: string) => `_clearline-sso.${domain}`;
const txtValue = (token: string) => `clearline-sso=${token}`;

/** Outstanding requests live in D1 so the response can land on any Worker instance. */
function requestCache(db: D1Database): CacheProvider {
  return {
    async saveAsync(key: string, value: string): Promise<CacheItem | null> {
      const createdAt = Date.now();
      await db.prepare(`INSERT OR REPLACE INTO saml_requests (id, value, expires_at) VALUES (?, ?, ?)`).bind(key, value, createdAt + REQUEST_TTL).run();
      return { value, createdAt };
    },
    async getAsync(key: string): Promise<string | null> {
      const row = await db.prepare(`SELECT value FROM saml_requests WHERE id = ? AND expires_at > ?`).bind(key, Date.now()).first<{ value: string }>();
      return row?.value ?? null;
    },
    async removeAsync(key: string | null): Promise<string | null> {
      if (!key) return null;
      const row = await db.prepare(`DELETE FROM saml_requests WHERE id = ? RETURNING value`).bind(key).first<{ value: string }>();
      return row?.value ?? null;
    },
  };
}

function samlFor(env: Env, conn: Connection): SAML {
  return new SAML({
    callbackUrl: acsUrl(env, conn.id),
    entryPoint: conn.idp_sso_url,
    issuer: spEntityId(env, conn.id),
    audience: spEntityId(env, conn.id),
    idpCert: conn.idp_cert,
    idpIssuer: conn.idp_entity_id,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    validateInResponseTo: ValidateInResponseTo.always,
    requestIdExpirationPeriodMs: REQUEST_TTL,
    cacheProvider: requestCache(env.DB),
    acceptedClockSkewMs: 120_000,
    identifierFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
    disableRequestedAuthnContext: true,
  });
}

/** A PEM or bare base64 certificate, normalised to bare base64 (what node-saml wants). */
function normaliseCert(raw: string): string {
  const b64 = raw.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+=*$/.test(b64) || b64.length < 200) throw new AppError("validation", "Paste the IdP's X.509 signing certificate (PEM or base64)");
  return b64;
}

/** The verified connection for an email's domain, if any. */
export async function connectionForEmail(env: Env, email: string): Promise<Connection | null> {
  const domain = email.split("@")[1]?.toLowerCase();
  if (!domain) return null;
  return env.DB.prepare(`SELECT * FROM sso_connections WHERE domain = ? AND verified_at IS NOT NULL`).bind(domain).first<Connection>();
}

/**
 * Other sign-in methods call this: when a verified domain requires SSO, people at that domain must
 * use it (links, codes, passkeys and Google/Microsoft are refused).
 */
export async function assertSsoNotRequired(env: Env, email: string): Promise<void> {
  const conn = await connectionForEmail(env, email);
  if (conn?.enforce) throw new AppError("forbidden", "Your organization requires single sign-on. Use \"Sign in with SSO\".");
}

// ------------------------------------------------------------------ admin (mounted at /w/:wid)

export const ssoAdmin = new Hono<AppEnv>();

const configInput = z.object({
  domain: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^([a-z0-9-]+\.)+[a-z]{2,}$/, "Enter your email domain, like acme.com"),
  idp_entity_id: z.string().trim().min(1).max(500),
  idp_sso_url: z.string().trim().url().max(1000).refine((u) => u.startsWith("https://"), "The IdP sign-in URL must use https"),
  idp_cert: z.string().trim().min(100).max(10_000),
  auto_join_role: z.enum(["member", "viewer"]).nullable().default(null),
});

function present(env: Env, conn: Connection | null) {
  if (!conn) return null;
  return {
    id: conn.id,
    domain: conn.domain,
    idp_entity_id: conn.idp_entity_id,
    idp_sso_url: conn.idp_sso_url,
    has_cert: Boolean(conn.idp_cert),
    verified: Boolean(conn.verified_at),
    enforce: Boolean(conn.enforce),
    auto_join_role: conn.auto_join_role,
    last_success_at: conn.last_success_at,
    // What to give the IdP, and the DNS record that proves the domain.
    sp_entity_id: spEntityId(env, conn.id),
    acs_url: acsUrl(env, conn.id),
    metadata_url: `${spEntityId(env, conn.id)}/metadata`,
    dns: { type: "TXT", name: txtName(conn.domain), value: txtValue(conn.verify_token) },
  };
}

const own = (c: Ctx) => c.env.DB.prepare(`SELECT * FROM sso_connections WHERE workspace_id = ?`).bind(c.get("membership").workspace_id).first<Connection>();

ssoAdmin.get("/sso", async (c) => {
  requireRole(c, "admin");
  return c.json({ connection: present(c.env, await own(c)) });
});

ssoAdmin.put("/sso", async (c) => {
  requireRole(c, "admin");
  if (c.get("apiKey")) throw new AppError("forbidden", "Single sign-on is set up from the app");
  const input = parse(configInput, await jsonBody(c, 20_000));
  if (FREEMAIL.has(input.domain)) throw new AppError("validation", "Use your company's own email domain, not a free mail provider");
  const cert = normaliseCert(input.idp_cert);
  const wid = c.get("membership").workspace_id;
  const now = Date.now();
  const current = await own(c);
  if (current) {
    // A new domain must be proven again; a new certificate or URL turns enforcement off until it works.
    const domainChanged = current.domain !== input.domain;
    const idpChanged = domainChanged || current.idp_cert !== cert || current.idp_sso_url !== input.idp_sso_url || current.idp_entity_id !== input.idp_entity_id;
    await c.env.DB.prepare(
      `UPDATE sso_connections SET domain = ?, idp_entity_id = ?, idp_sso_url = ?, idp_cert = ?, auto_join_role = ?, updated_at = ?,
         verify_token = CASE WHEN ? THEN ? ELSE verify_token END,
         verified_at = CASE WHEN ? THEN NULL ELSE verified_at END,
         enforce = CASE WHEN ? THEN 0 ELSE enforce END,
         last_success_at = CASE WHEN ? THEN NULL ELSE last_success_at END
       WHERE id = ?`,
    )
      .bind(input.domain, input.idp_entity_id, input.idp_sso_url, cert, input.auto_join_role, now, domainChanged ? 1 : 0, randomToken(16), domainChanged ? 1 : 0, idpChanged ? 1 : 0, idpChanged ? 1 : 0, current.id)
      .run();
  } else {
    await c.env.DB.prepare(
      `INSERT INTO sso_connections (id, workspace_id, domain, idp_entity_id, idp_sso_url, idp_cert, verify_token, auto_join_role, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(ulid(), wid, input.domain, input.idp_entity_id, input.idp_sso_url, cert, randomToken(16), input.auto_join_role, c.get("user").id, now, now)
      .run();
  }
  await workspaceStub(c.env, wid).logSecurityEvent("sso_configured", "workspace", null, c.get("user").id, { domain: input.domain, idp: input.idp_entity_id });
  return c.json({ connection: present(c.env, await own(c)) });
});

/** Look the TXT record up (DNS over HTTPS) and mark the domain proven. */
ssoAdmin.post("/sso/verify", async (c) => {
  requireRole(c, "admin");
  const conn = await own(c);
  if (!conn) throw new AppError("not_found", "Set up single sign-on first");
  const found = await lookupTxt(txtName(conn.domain));
  if (!found.includes(txtValue(conn.verify_token))) {
    throw new AppError("validation", `Couldn't find the TXT record yet. Add ${txtName(conn.domain)} = ${txtValue(conn.verify_token)} and try again (DNS can take a few minutes).`);
  }
  const taken = await c.env.DB.prepare(`SELECT workspace_id FROM sso_connections WHERE domain = ? AND verified_at IS NOT NULL AND id <> ?`).bind(conn.domain, conn.id).first();
  if (taken) throw new AppError("conflict", "Another workspace already uses single sign-on for this domain");
  await c.env.DB.prepare(`UPDATE sso_connections SET verified_at = ?, updated_at = ? WHERE id = ?`).bind(Date.now(), Date.now(), conn.id).run();
  return c.json({ connection: present(c.env, await own(c)) });
});

ssoAdmin.patch("/sso", async (c) => {
  requireRole(c, "admin");
  const { enforce } = parse(z.object({ enforce: z.boolean() }), await jsonBody(c, 1_000));
  const conn = await own(c);
  if (!conn) throw new AppError("not_found", "Set up single sign-on first");
  if (enforce && (!conn.verified_at || !conn.last_success_at)) {
    throw new AppError("validation", "Verify the domain and sign in once with SSO before requiring it, so nobody gets locked out");
  }
  await c.env.DB.prepare(`UPDATE sso_connections SET enforce = ?, updated_at = ? WHERE id = ?`).bind(enforce ? 1 : 0, Date.now(), conn.id).run();
  await workspaceStub(c.env, conn.workspace_id).logSecurityEvent("sso_configured", "workspace", null, c.get("user").id, { enforce });
  return c.json({ connection: present(c.env, await own(c)) });
});

ssoAdmin.delete("/sso", async (c) => {
  requireRole(c, "admin");
  const conn = await own(c);
  if (!conn) return c.body(null, 204);
  await c.env.DB.prepare(`DELETE FROM sso_connections WHERE id = ?`).bind(conn.id).run();
  await workspaceStub(c.env, conn.workspace_id).logSecurityEvent("sso_removed", "workspace", null, c.get("user").id, { domain: conn.domain });
  return c.body(null, 204);
});

/** TXT record strings for a name, via Cloudflare's DNS-over-HTTPS JSON API. */
async function lookupTxt(name: string): Promise<string[]> {
  const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`, {
    headers: { accept: "application/dns-json" },
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) throw new AppError("unavailable", "Couldn't check DNS right now. Try again in a minute.");
  const body = (await res.json()) as { Answer?: { type: number; data: string }[] };
  // TXT data comes quoted, possibly split into several quoted chunks.
  return (body.Answer ?? []).filter((a) => a.type === 16).map((a) => a.data.replace(/"\s*"/g, "").replace(/^"|"$/g, ""));
}

// ------------------------------------------------------------------ sign-in (public)

export const ssoAuth = new Hono<AppEnv>();
const fail = (c: Ctx, code: string) => c.redirect(`/login?error=${code}`, 302);

/** Start: the login page sends the email; we send the browser to that domain's IdP. */
ssoAuth.get("/auth/sso/start", async (c) => {
  const email = (c.req.query("email") ?? "").trim().toLowerCase();
  const conn = email.includes("@") ? await connectionForEmail(c.env, email) : null;
  if (!conn) return fail(c, "sso_not_set_up");
  const next = safeNextPath(c.req.query("next"), c.env.APP_URL) ?? "";
  const url = await samlFor(c.env, conn).getAuthorizeUrlAsync(next, new URL(c.env.APP_URL).host, {});
  return c.redirect(url, 302);
});

/** SP metadata for the IdP admin (entity id, ACS URL). */
ssoAuth.get("/auth/sso/:id/metadata", async (c) => {
  const conn = await c.env.DB.prepare(`SELECT * FROM sso_connections WHERE id = ?`).bind(c.req.param("id")).first<Connection>();
  if (!conn) throw new AppError("not_found", "Not found");
  const xml = samlFor(c.env, conn).generateServiceProviderMetadata(null, null);
  return c.body(xml, 200, { "content-type": "application/samlmetadata+xml" });
});

/** The IdP posts the signed response here. */
ssoAuth.post("/auth/sso/:id/acs", async (c) => {
  const conn = await c.env.DB.prepare(`SELECT * FROM sso_connections WHERE id = ?`).bind(c.req.param("id")).first<Connection>();
  if (!conn?.verified_at) return fail(c, "sso_not_set_up");
  const form = await c.req.parseBody();
  const samlResponse = typeof form.SAMLResponse === "string" ? form.SAMLResponse : "";
  if (!samlResponse || samlResponse.length > 200_000) return fail(c, "sso_failed");
  let profile: Record<string, unknown> | null;
  try {
    ({ profile } = (await samlFor(c.env, conn).validatePostResponseAsync({ SAMLResponse: samlResponse })) as { profile: Record<string, unknown> | null });
  } catch (err) {
    console.warn(JSON.stringify({ level: "warn", where: "sso-acs", connection: conn.id, error: String(err).slice(0, 300) }));
    return fail(c, "sso_failed");
  }
  const email = String(
    profile?.email ?? profile?.mail ?? profile?.["http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress"] ?? profile?.nameID ?? "",
  )
    .trim()
    .toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.split("@")[1] !== conn.domain) return fail(c, "sso_wrong_domain");

  const now = Date.now();
  await c.env.DB.prepare(`INSERT OR IGNORE INTO users (id, email, created_at) VALUES (?, ?, ?)`).bind(ulid(), email, now).run();
  const user = await c.env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(email).first<{ id: string }>();
  if (!user) return fail(c, "sso_failed");
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`).bind(now, user.id),
    c.env.DB.prepare(`UPDATE sso_connections SET last_success_at = ? WHERE id = ?`).bind(now, conn.id),
    // Just-in-time: people from the domain join the workspace on first sign-in, if the admin allows it.
    ...(conn.auto_join_role
      ? [c.env.DB.prepare(`INSERT OR IGNORE INTO memberships (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)`).bind(conn.workspace_id, user.id, conn.auto_join_role, now)]
      : []),
  ]);
  await createSession(c, user.id);
  const relay = typeof form.RelayState === "string" ? form.RelayState : "";
  return c.redirect(safeNextPath(relay, c.env.APP_URL) ?? "/", 302);
});
