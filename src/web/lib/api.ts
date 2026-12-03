/** Thin fetch wrapper: JSON in/out, problem+json errors as ApiError. */
import { ApiError } from "../../shared/apiError";

export { ApiError };

/** The server wants a fresh sign-in before this change (adding a passkey, deleting the account). */
export function needsReauth(e: unknown): boolean {
  return e instanceof ApiError && (e.errors as unknown as { reauth?: boolean } | undefined)?.reauth === true;
}

/** Sign out and come back to `next` after signing in again. */
export async function reauthenticate(next: string): Promise<void> {
  await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" }).catch(() => {});
  window.location.assign(`/login?next=${encodeURIComponent(next)}`);
}

export async function api<T = unknown>(
  path: string,
  opts: { method?: string; body?: unknown; version?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (opts.version !== undefined) headers["if-match"] = `"${opts.version}"`;
  const res = await fetch(`/api${path}`, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    credentials: "same-origin",
    signal: opts.signal,
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new ApiError(res.status, data?.detail ?? `Request failed (${res.status})`, data?.errors);
  }
  return data as T;
}

export interface NotifyPrefs {
  mention_email: boolean;
  task_email: boolean;
  quote_email: boolean;
}
export interface Me {
  user: {
    id: string;
    email: string;
    name: string | null;
    timezone: string | null;
    digest: boolean;
    notify_prefs?: NotifyPrefs;
    email_signature?: string | null;
  };
  workspaces: { id: string; name: string; role: Role; inbound_address: string }[];
}
export interface SessionInfo {
  id: string;
  device: string;
  user_agent: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  current: boolean;
}
export type Role = "owner" | "admin" | "member" | "viewer";

export interface Rec {
  id: string;
  version: number;
  created_at: number;
  updated_at: number;
  custom?: Record<string, string | number | boolean>;
  tags?: { id: string; name: string; color: string }[];
  [k: string]: unknown;
}
export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}
export interface Stage {
  id: string;
  name: string;
  kind: "open" | "won" | "lost";
  probability: number;
  position: number;
  rotting_days?: number | null;
}
export interface Pipeline {
  id: string;
  name: string;
  stages: Stage[];
}
export interface FieldDef {
  id: string;
  /** "people" | "companies" | "deals", or a custom object's id. */
  object_type: string;
  key: string;
  label: string;
  type: "text" | "number" | "date" | "select" | "checkbox" | "url";
  options: string[];
}
export interface ObjectDef {
  id: string;
  singular: string;
  plural: string;
  icon: string;
  link_companies: number;
  link_people: number;
  link_deals: number;
  record_count: number;
}
export interface Activity {
  id: string;
  type: "note" | "email" | "call" | "meeting" | "system";
  subject: string | null;
  body: string | null;
  /** The timeline cuts long emails short; GET /activities/:id has the full text. */
  body_truncated?: number | boolean;
  direction: "inbound" | "outbound" | null;
  occurred_at: number;
  updated_at?: number | null;
  pinned?: number | boolean;
  actor_id: string | null;
  metadata: { from?: { email: string; name?: string }; to?: { email: string }[]; attachments?: string[] };
  tracking?: {
    opens: number;
    first_opened_at: number | null;
    last_opened_at: number | null;
    clicks: number;
    first_clicked_at: number | null;
    last_clicked_at: number | null;
  } | null;
}
export interface TimelinePage extends Page<Activity> {
  pinned_items?: Activity[];
}
export interface TrashItem {
  type: "people" | "companies" | "deals" | "tasks" | "records";
  id: string;
  title: string;
  subtitle: string | null;
  deleted_at: number;
}
export interface Member {
  id: string;
  email: string;
  name: string | null;
  role: Role;
}
