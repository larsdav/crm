import { MEMBER_PERMISSIONS, type MemberPermission } from "../../shared/permissions";
import type { Context } from "hono";
import type { z } from "zod";
import type { Role } from "../../shared/schema";
import { AppError } from "./errors";

export interface User {
  id: string;
  email: string;
  name: string | null;
}
export interface Membership {
  workspace_id: string;
  workspace_name: string;
  inbound_alias: string;
  role: Role;
}

export type AppEnv = {
  Bindings: Env;
  Variables: {
    user: User;
    sessionHash: string;
    membership: Membership;
    requestId: string;
    /** Set when the request authenticated with an API key instead of a session. */
    apiKey?: { id: string; workspace_id: string; role: "member" | "viewer"; workspace_name: string; inbound_alias: string };
    /** Membership read together with the session for /w/:wid routes (null = not a member). */
    preloadedMembership?: Membership | null;
  };
};
export type Ctx = Context<AppEnv>;

/** Parse untrusted input; throws a 422 with field-level messages on failure. */
export function parse<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  const r = schema.safeParse(data);
  if (!r.success) {
    const errors = r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
    throw new AppError("validation", errors[0]?.message ?? "Invalid input", errors);
  }
  return r.data;
}

/**
 * Read the request body, at most `maxBytes`. Counts the bytes as they arrive, so a body sent
 * without a length (chunked) can't get past the limit either.
 */
export async function limitedBody(c: Ctx, maxBytes: number, message = "Request body too large"): Promise<Uint8Array> {
  const len = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(len) && len > maxBytes) throw new AppError("bad_request", message);
  const stream = c.req.raw.body;
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new AppError("bad_request", message);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return all;
}

export async function jsonBody(c: Ctx, maxBytes = 1_000_000): Promise<unknown> {
  const text = new TextDecoder().decode(await limitedBody(c, maxBytes));
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new AppError("bad_request", "Body must be valid JSON");
  }
}

/** Strict parser for If-Match version headers ("<int>", W/"<int>", or <int>). Ignores "*"; rejects malformed values. */
export function parseIfMatch(c: Ctx): number | undefined {
  const raw = c.req.header("if-match")?.trim();
  if (!raw || raw === "*") return undefined;
  const m = /^(?:W\/)?"?(\d+)"?$/.exec(raw);
  if (!m) throw new AppError("bad_request", "Invalid If-Match header");
  const v = Number(m[1]);
  if (!Number.isSafeInteger(v) || v < 0) throw new AppError("bad_request", "Invalid If-Match header");
  return v;
}

const RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };
export function hasRole(role: Role, min: Role) {
  return RANK[role] >= RANK[min];
}
export function requireRole(c: Ctx, min: Role) {
  if (!hasRole(c.get("membership").role, min)) throw new AppError("forbidden", "You don't have permission to do that");
}

/**
 * Admins and owners can do everything; members only what the workspace allows them (Settings >
 * People > Member permissions). Viewers are already stopped by requireRole on every write.
 */
export async function requirePermission(c: Ctx, permission: MemberPermission) {
  const role = c.get("membership").role;
  if (role === "owner" || role === "admin") return;
  const perms = await workspaceStub(c.env, c.get("membership").workspace_id).memberPermissions();
  if (!perms[permission]) {
    throw new AppError("forbidden", `Your workspace admin has turned off "${MEMBER_PERMISSIONS[permission]}" for members`);
  }
}

/** Who is looking, for owner-only visibility: admins and owners see everything. */
export function viewerOf(c: Ctx): { userId: string; isAdmin: boolean } {
  const r = c.get("membership").role;
  return { userId: c.get("user").id, isAdmin: r === "owner" || r === "admin" };
}

export function workspaceStub(env: Env, workspaceId: string) {
  return env.WORKSPACE.getByName(workspaceId);
}

export function clientIp(c: Ctx) {
  return c.req.header("cf-connecting-ip") ?? "unknown";
}

/**
 * Whether sign-in/invite links may be returned in API responses instead of
 * emailed. Only for local development on localhost and the test runner, so a
 * deploy that forgot to change ENVIRONMENT still can't leak login links.
 */
export function exposeDevLinks(c: Ctx): boolean {
  if (c.env.ENVIRONMENT === "test") return true;
  const host = new URL(c.req.url).hostname;
  return c.env.ENVIRONMENT === "development" && (host === "localhost" || host === "127.0.0.1");
}
