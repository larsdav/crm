/**
 * SAML single sign-on end to end: a fake identity provider signs real SAML responses with a
 * test-only key, and each of the safety checks in routes/sso.ts gets an attacker's attempt.
 */
import { env, exports } from "cloudflare:workers";
import { SignedXml } from "xml-crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EVIL_KEY, IDP_CERT, IDP_KEY } from "./fixtures/saml-keys";
import { SESSION_COOKIE } from "../src/worker/lib/session";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

const DOMAIN = "acme-sso.example";
const IDP = "https://idp.acme-sso.example/entity";

let admin: Session;
let wid: string;
let connId: string;
let verifyValue: string;
const w = (p: string) => `/w/${wid}${p}`;

afterEach(() => vi.restoreAllMocks());

/** DNS over HTTPS, answered with the given TXT strings. */
function fakeDns(txt: string[]) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://cloudflare-dns.com/")) throw new Error(`unexpected fetch ${url}`);
    return Response.json({ Answer: txt.map((t) => ({ type: 16, data: `"${t}"` })) });
  });
}

let ipCounter = 0;
/** Each simulated browser has its own IP, so the per-IP sign-in limit doesn't interfere. */
const nextIp = () => `198.18.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

/** A browser that has started SSO: the request id the response must answer, and its nonce cookie. */
interface Started {
  id: string;
  cookie: string;
}

const rawStart = (email: string, next = "/", ip = nextIp()) =>
  exports.default.fetch(`${ORIGIN}/api/auth/sso/start?email=${encodeURIComponent(email)}&next=${encodeURIComponent(next)}`, {
    redirect: "manual",
    headers: { "cf-connecting-ip": ip },
  });

/** Start sign-in like the login page does. */
async function startSso(email: string, next = "/"): Promise<Started> {
  const res = await rawStart(email, next);
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("location")!);
  expect(location.origin + location.pathname).toBe("https://idp.acme-sso.example/sso");
  const deflated = Uint8Array.from(atob(location.searchParams.get("SAMLRequest")!), (ch) => ch.charCodeAt(0));
  const xml = await new Response(new Blob([deflated]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
  const nonce = res.headers.getSetCookie().find((c) => c.startsWith("__Host-sso="));
  expect(nonce).toMatch(/SameSite=None/i);
  expect(nonce).toMatch(/HttpOnly/i);
  return { id: /ID="([^"]+)"/.exec(xml)![1], cookie: nonce!.split(";")[0] };
}

const iso = (ms: number) => new Date(ms).toISOString();

/** A SAML Response whose assertion is signed with `key`, as Okta or Entra ID would send it. */
function samlResponse(opts: { inResponseTo: string; email: string; key?: string; audience?: string; issuer?: string }): string {
  const now = Date.now();
  const acs = `${env.APP_URL}/api/auth/sso/${connId}/acs`;
  const audience = opts.audience ?? `${env.APP_URL}/api/auth/sso/${connId}`;
  const issuer = opts.issuer ?? IDP;
  const assertionId = `_a${crypto.randomUUID().replaceAll("-", "")}`;
  const assertion =
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" Version="2.0" IssueInstant="${iso(now)}">` +
    `<saml:Issuer>${issuer}</saml:Issuer>` +
    `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${opts.email}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${opts.inResponseTo}" NotOnOrAfter="${iso(now + 300_000)}" Recipient="${acs}"/></saml:SubjectConfirmation></saml:Subject>` +
    `<saml:Conditions NotBefore="${iso(now - 60_000)}" NotOnOrAfter="${iso(now + 300_000)}"><saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
    `<saml:AuthnStatement AuthnInstant="${iso(now)}" SessionIndex="${assertionId}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
    `</saml:Assertion>`;
  const sig = new SignedXml({
    privateKey: opts.key ?? IDP_KEY,
    signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
    canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#",
  });
  sig.addReference({
    xpath: "//*[local-name(.)='Assertion']",
    transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature", "http://www.w3.org/2001/10/xml-exc-c14n#"],
    digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256",
  });
  sig.computeSignature(assertion, { location: { reference: "//*[local-name(.)='Issuer']", action: "after" } });
  const xml =
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_r${crypto.randomUUID().replaceAll("-", "")}" Version="2.0" IssueInstant="${iso(now)}" Destination="${acs}" InResponseTo="${opts.inResponseTo}">` +
    `<saml:Issuer xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">${issuer}</saml:Issuer>` +
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>` +
    sig.getSignedXml() +
    `</samlp:Response>`;
  return btoa(xml);
}

/**
 * The IdP's form post to the ACS URL (cross-site: the IdP's origin, not ours), from the browser
 * holding `browserCookie` (the nonce cookie set by /start), or from one without it.
 */
async function postAcs(samlResponseB64: string, browserCookie: string | null, relay = "", ip = nextIp()) {
  const body = new URLSearchParams({ SAMLResponse: samlResponseB64, RelayState: relay }).toString();
  const res = await exports.default.fetch(`${ORIGIN}/api/auth/sso/${connId}/acs`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "content-length": String(body.length),
      "cf-connecting-ip": ip,
      origin: "https://idp.acme-sso.example",
      ...(browserCookie ? { cookie: browserCookie } : {}),
    },
    body,
  });
  // Only the session cookie counts (the D1 bookmark cookie is set on every response).
  const session = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  return { status: res.status, location: res.headers.get("location") ?? "", cookie: session?.split(";")[0] ?? null };
}

async function signInWithSso(email: string, next = "/") {
  const started = await startSso(email, next);
  return postAcs(samlResponse({ inResponseTo: started.id, email }), started.cookie, next);
}

beforeAll(async () => {
  admin = await signIn(uniqueEmail("sso-admin"));
  wid = await createWorkspace(admin, "SSO Co");
});

describe("SAML single sign-on", () => {
  let adminUser: Session;
  const base = { domain: DOMAIN, idp_entity_id: IDP, idp_sso_url: "https://idp.acme-sso.example/sso", idp_cert: IDP_CERT, auto_join_role: "member" };

  it("only the owner sets it up; free mail and bad certificates are refused", async () => {
    const send = vi.spyOn(env.EMAIL, "send");
    expect((await api(w("/sso"), { method: "PUT", body: { ...base, domain: "gmail.com" }, session: admin })).status).toBe(422);
    expect((await api(w("/sso"), { method: "PUT", body: { ...base, idp_cert: "x".repeat(150) }, session: admin })).status).toBe(422);
    expect((await api(w("/sso"), { method: "PUT", body: { ...base, idp_sso_url: "http://idp.acme-sso.example/sso" }, session: admin })).status).toBe(422);

    const res = await api(w("/sso"), { method: "PUT", body: base, session: admin });
    expect(res.status).toBe(200);
    const conn = res.json.connection;
    expect(conn).toMatchObject({ domain: DOMAIN, verified: false, enforce: false, has_cert: true });
    expect(conn).not.toHaveProperty("idp_cert");
    expect(conn.dns.name).toBe(`_clearline-sso.${DOMAIN}`);
    connId = conn.id;
    verifyValue = conn.dns.value;
    // The owner is told about every change (in case it wasn't them).
    await vi.waitFor(() => expect(send.mock.calls.some(([m]) => String((m as { subject: string }).subject).includes("Single sign-on settings changed"))).toBe(true));

    // A member can't see or change it.
    const member = await signIn(uniqueEmail("sso-member"));
    await joinAs(member, "member");
    expect((await api(w("/sso"), { session: member })).status).toBe(403);
    expect((await api(w("/sso"), { method: "PUT", body: base, session: member })).status).toBe(403);

    // An admin can see it, but can't change, verify, require or remove it.
    adminUser = await signIn(uniqueEmail("sso-second-admin"));
    await joinAs(adminUser, "admin");
    expect((await api(w("/sso"), { session: adminUser })).status).toBe(200);
    expect((await api(w("/sso"), { method: "PUT", body: { ...base, idp_sso_url: "https://evil.example/sso" }, session: adminUser })).status).toBe(403);
    expect((await api(w("/sso/verify"), { method: "POST", session: adminUser })).status).toBe(403);
    expect((await api(w("/sso"), { method: "PATCH", body: { enforce: false }, session: adminUser })).status).toBe(403);
    expect((await api(w("/sso"), { method: "DELETE", session: adminUser })).status).toBe(403);

    // The metadata the IdP admin imports names our entity id and ACS URL.
    const meta = await exports.default.fetch(`${ORIGIN}/api/auth/sso/${connId}/metadata`);
    const xml = await meta.text();
    expect(xml).toContain(`entityID="${env.APP_URL}/api/auth/sso/${connId}"`);
    expect(xml).toContain(`Location="${env.APP_URL}/api/auth/sso/${connId}/acs"`);
  });

  it("does nothing until the domain is proven with a DNS record", async () => {
    // Unverified: the login page's SSO button says it isn't set up, and the ACS refuses.
    const start = await rawStart(`amy@${DOMAIN}`);
    expect(start.headers.get("location")).toBe("/login?error=sso_not_set_up");
    expect((await postAcs(btoa("<x/>"), null)).location).toBe("/login?error=sso_not_set_up");

    fakeDns(["v=spf1 -all"]);
    expect((await api(w("/sso/verify"), { method: "POST", session: admin })).status).toBe(422);
    fakeDns([verifyValue]);
    const ok = await api(w("/sso/verify"), { method: "POST", session: admin });
    expect(ok.status).toBe(200);
    expect(ok.json.connection.verified).toBe(true);
  });

  it("can't claim a domain another workspace already verified", async () => {
    const other = await signIn(uniqueEmail("sso-rival"));
    const rivalWs = await createWorkspace(other, "Rival");
    const body = { domain: DOMAIN, idp_entity_id: "https://evil.example", idp_sso_url: "https://evil.example/sso", idp_cert: IDP_CERT };
    const put = await api(`/w/${rivalWs}/sso`, { method: "PUT", body, session: other });
    expect(put.status).toBe(200);
    fakeDns([put.json.connection.dns.value]);
    expect((await api(`/w/${rivalWs}/sso/verify`, { method: "POST", session: other })).status).toBe(409);
  });

  it("can't be required before anyone has signed in with it", async () => {
    const res = await api(w("/sso"), { method: "PATCH", body: { enforce: true }, session: admin });
    expect(res.status).toBe(422);
  });

  it("signs a person in from a signed response and adds them to the workspace", async () => {
    const email = `amy@${DOMAIN}`;
    const res = await signInWithSso(email, `/w/${wid}/today`);
    expect(res.status).toBe(302);
    expect(res.location).toBe(`/w/${wid}/today`);
    expect(res.cookie).toBeTruthy();
    const me = await api("/me", { session: { cookie: res.cookie!, email } });
    expect(me.json.user.email).toBe(email);
    const ws = await api(w(""), { session: { cookie: res.cookie!, email } });
    expect(ws.json.role).toBe("member");
  });

  it("refuses a response posted from a browser that didn't start sign-in (login CSRF)", async () => {
    // The attacker starts SSO for their own account and gets a valid response for it...
    const attacker = await startSso(`mallory@${DOMAIN}`);
    const response = samlResponse({ inResponseTo: attacker.id, email: `mallory@${DOMAIN}` });
    // ...then makes the victim's browser post it: no nonce cookie, or the victim's own one.
    expect((await postAcs(response, null)).location).toBe("/login?error=sso_failed");
    const victim = await startSso(`victim@${DOMAIN}`);
    const crossed = await postAcs(response, victim.cookie);
    expect(crossed.location).toBe("/login?error=sso_failed");
    expect(crossed.cookie).toBeNull();
    // Any failed attempt retires the request (fail closed): the response is now useless everywhere.
    expect((await postAcs(response, attacker.cookie)).cookie).toBeNull();
  });

  it("refuses a replayed response, even two copies at the same moment", async () => {
    const started = await startSso(`replay@${DOMAIN}`);
    const response = samlResponse({ inResponseTo: started.id, email: `replay@${DOMAIN}` });
    const both = await Promise.all([postAcs(response, started.cookie), postAcs(response, started.cookie), postAcs(response, started.cookie)]);
    expect(both.filter((r) => r.cookie)).toHaveLength(1);
    const again = await postAcs(response, started.cookie);
    expect(again.location).toBe("/login?error=sso_failed");
    expect(again.cookie).toBeNull();
  });

  it("refuses a response it never asked for (IdP-initiated or forged request id)", async () => {
    const started = await startSso(`amy@${DOMAIN}`);
    const res = await postAcs(samlResponse({ inResponseTo: "_never-requested", email: `amy@${DOMAIN}` }), started.cookie);
    expect(res.location).toBe("/login?error=sso_failed");
  });

  it("refuses a response signed by any other key", async () => {
    const started = await startSso(`amy@${DOMAIN}`);
    const res = await postAcs(samlResponse({ inResponseTo: started.id, email: `amy@${DOMAIN}`, key: EVIL_KEY }), started.cookie);
    expect(res.location).toBe("/login?error=sso_failed");
    expect(res.cookie).toBeNull();
  });

  it("refuses a response meant for another service (wrong audience)", async () => {
    const started = await startSso(`amy@${DOMAIN}`);
    const res = await postAcs(samlResponse({ inResponseTo: started.id, email: `amy@${DOMAIN}`, audience: "https://other-app.example" }), started.cookie);
    expect(res.location).toBe("/login?error=sso_failed");
  });

  it("refuses a person outside the verified domain, even with a valid signature", async () => {
    const started = await startSso(`amy@${DOMAIN}`);
    const res = await postAcs(samlResponse({ inResponseTo: started.id, email: "ceo@victim.example" }), started.cookie);
    expect(res.location).toBe("/login?error=sso_wrong_domain");
    expect(res.cookie).toBeNull();
  });

  it("refuses an oversized or unsized response body before reading it", async () => {
    const started = await startSso(`amy@${DOMAIN}`);
    const big = await exports.default.fetch(`${ORIGIN}/api/auth/sso/${connId}/acs`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", "content-length": "5000000", "cf-connecting-ip": nextIp(), cookie: started.cookie },
      body: "SAMLResponse=x",
    });
    expect(big.headers.get("location")).toBe("/login?error=sso_failed");
  });

  it("never redirects off-site after sign-in", async () => {
    const res = await signInWithSso(`amy@${DOMAIN}`, "https://evil.example/steal");
    expect(res.location).toBe("/");
  });

  it("limits how often one IP can start sign-in (each start writes a row)", async () => {
    const ip = "198.19.0.1";
    const codes: string[] = [];
    for (let i = 0; i < 12; i++) codes.push((await rawStart(`amy@${DOMAIN}`, "/", ip)).headers.get("location") ?? "");
    expect(codes.filter((l) => l === "/login?error=rate_limited").length).toBeGreaterThan(0);
    expect(codes[0]).toMatch(/^https:\/\/idp\./);
  });

  it("once required, other sign-in methods are refused and their sessions end, for that domain only", async () => {
    // Before enforcement, someone at the domain signs in with an email link; an SSO user too.
    const carol = await signIn(`carol@${DOMAIN}`);
    const viaSso = await signInWithSso(`dave@${DOMAIN}`);
    const outsider = await signIn(uniqueEmail("outsider"));

    const on = await api(w("/sso"), { method: "PATCH", body: { enforce: true }, session: admin });
    expect(on.status).toBe(200);
    expect(on.json.connection.enforce).toBe(true);
    expect(on.json.signed_out).toBeGreaterThanOrEqual(1);

    expect((await api("/me", { session: carol })).status).toBe(401);
    expect((await api("/me", { session: { cookie: viaSso.cookie!, email: `dave@${DOMAIN}` } })).status).toBe(200);
    expect((await api("/me", { session: outsider })).status).toBe(200);
    expect((await api("/me", { session: admin })).status).toBe(200);

    const link = await api("/auth/magic-link", { body: { email: `bob@${DOMAIN}` }, headers: { "cf-connecting-ip": "198.51.100.77" } });
    expect(link.status).toBe(403);
    expect(link.json.detail).toMatch(/single sign-on/);
    // Other domains are unaffected, and SSO itself still works.
    await signIn(uniqueEmail("unaffected"));
    expect((await signInWithSso(`bob@${DOMAIN}`)).cookie).toBeTruthy();
  });

  it("any change to the IdP needs a fresh DNS proof and turns enforcement off", async () => {
    const before = (await api(w("/sso"), { session: admin })).json.connection;
    const changed = await api(w("/sso"), { method: "PUT", body: { ...base, idp_entity_id: `${IDP}/v2` }, session: admin });
    expect(changed.json.connection).toMatchObject({ verified: false, enforce: false, last_success_at: null });
    expect(changed.json.connection.dns.value).not.toBe(before.dns.value);
    // Until it's proven again, nobody signs in through the new IdP.
    expect((await rawStart(`amy@${DOMAIN}`)).headers.get("location")).toBe("/login?error=sso_not_set_up");
    fakeDns([before.dns.value]);
    expect((await api(w("/sso/verify"), { method: "POST", session: admin })).status).toBe(422);
    fakeDns([changed.json.connection.dns.value]);
    expect((await api(w("/sso/verify"), { method: "POST", session: admin })).json.connection.verified).toBe(true);
    // Only the auto-join setting changed: no new proof needed.
    const roleOnly = await api(w("/sso"), { method: "PUT", body: { ...base, idp_entity_id: `${IDP}/v2`, auto_join_role: "viewer" }, session: admin });
    expect(roleOnly.json.connection.verified).toBe(true);
  });

  it("is logged in the audit trail and can be removed", async () => {
    const audit = await api(w("/audit?security=1"), { session: admin });
    expect(audit.json.items.map((e: { type: string }) => e.type)).toContain("sso_configured");
    expect((await api(w("/sso"), { method: "DELETE", session: admin })).status).toBe(204);
    expect((await api(w("/sso"), { session: admin })).json.connection).toBeNull();
    expect((await rawStart(`amy@${DOMAIN}`)).headers.get("location")).toBe("/login?error=sso_not_set_up");
  });
});

describe("sessions", () => {
  it("record how they were signed in, and signing in again from the same browser replaces the old one", async () => {
    const s = await signIn(uniqueEmail("resign"));
    const row = await env.DB.prepare(`SELECT method FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = ?`).bind(s.email).first<{ method: string }>();
    expect(row?.method).toBe("email");
    const before = await env.DB.prepare(`SELECT count(*) AS n FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = ?`).bind(s.email).first<number>("n");
    // Sign in again from the browser that still holds the first cookie.
    const link = await api("/auth/magic-link", { body: { email: s.email }, headers: { "cf-connecting-ip": "203.0.113.250" } });
    const token = new URL(link.json.dev_link).hash.replace("#token=", "");
    const res = await api("/auth/verify", { body: { token }, session: s, headers: { "cf-connecting-ip": "203.0.113.250" } });
    expect(res.status).toBe(200);
    const after = await env.DB.prepare(`SELECT count(*) AS n FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = ?`).bind(s.email).first<number>("n");
    expect(after).toBe(before);
    expect((await api("/me", { session: s })).status).toBe(401);
  });
});

/** Invite someone into the test workspace and accept as them. */
async function joinAs(s: Session, role: "admin" | "member" | "viewer") {
  const inv = await api(w("/invites"), { body: { email: s.email, role }, session: admin });
  const token = new URL(inv.json.dev_link).hash.replace("#token=", "");
  const res = await api("/invites/accept", { body: { token }, session: s });
  if (res.status !== 200) throw new Error(`accept failed ${res.status} ${JSON.stringify(res.json)}`);
}
