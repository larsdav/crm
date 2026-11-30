import { exports } from "cloudflare:workers";

export const ORIGIN = "https://crm.test";

export interface Session {
  cookie: string;
  email: string;
}

export async function api(
  path: string,
  opts: { method?: string; body?: unknown; session?: Session; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.session) headers.cookie = opts.session.cookie;
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  if (method !== "GET" && !("origin" in headers)) headers.origin = ORIGIN;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await exports.default.fetch(`${ORIGIN}/api${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json, headers: res.headers };
}

let ipCounter = 0;
/** Each simulated user signs in from its own IP so per-IP rate limits don't interfere. */
export async function signIn(email: string): Promise<Session> {
  const ip = `203.0.113.${++ipCounter % 250}`;
  const link = await api("/auth/magic-link", { body: { email }, headers: { "cf-connecting-ip": ip } });
  if (link.status !== 202) throw new Error(`magic-link failed: ${link.status} ${JSON.stringify(link.json)}`);
  const token = new URL(link.json.dev_link).hash.replace("#token=", "");
  const res = await exports.default.fetch(`${ORIGIN}/api/auth/verify`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ token }),
  });
  if (res.status !== 200) throw new Error(`verify failed: ${res.status}`);
  const cookie = res.headers.get("set-cookie")!.split(";")[0];
  return { cookie, email };
}

export async function createWorkspace(session: Session, name = "Acme Sales") {
  const res = await api("/workspaces", { body: { name }, session });
  if (res.status !== 201) throw new Error(`workspace failed: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json.id as string;
}

let counter = 0;
export const uniqueEmail = (prefix = "user") => `${prefix}${++counter}-${Date.now()}@example.org`;
