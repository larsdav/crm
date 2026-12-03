import { Hono } from "hono";
import { z } from "zod";
import { type AppEnv, clientIp, limitedBody, parse } from "../lib/context";
import { AppError } from "../lib/errors";

/**
 * Errors from people's browsers (a page that crashed, a promise nobody caught). Without this,
 * a broken page after a deploy is invisible until someone writes in. Each report becomes one
 * structured log line in Workers Logs plus a metrics data point; nothing is stored.
 *
 * Public, because the shareable pages (quotes, forms, booking) can break too. It's cheap to
 * call and capped per network so it can't be used to flood the logs.
 */
export const clientErrors = new Hono<AppEnv>();

export const MAX_CLIENT_ERROR_BYTES = 8 * 1024;

const report = z.object({
  kind: z.enum(["error", "unhandledrejection", "boundary", "route"]),
  message: z.string().max(1000),
  stack: z.string().max(6000).optional(),
  url: z.string().max(2000),
  build: z.string().max(64).optional(),
});

/** Paths that carry a secret token: keep the page kind, drop the token. Query strings and fragments can hold tokens too. */
export function redactPageUrl(raw: string): string {
  let path: string;
  try {
    path = new URL(raw, "https://x.invalid").pathname;
  } catch {
    return "";
  }
  return path
    .replace(/^\/(q|f|book)\/([^/]+)\/[^/]+/, "/$1/$2/:token")
    .replace(/^\/(auth\/verify|invite)\/.*/, "/$1")
    .slice(0, 300);
}

/** Error text sometimes quotes what someone typed; email addresses are the likeliest personal data in it. */
const scrub = (s: string, max: number) => s.replace(/[^\s@<>"']+@[^\s@<>"']+\.[a-z]{2,}/gi, "<email>").slice(0, max);

clientErrors.post("/client-errors", async (c) => {
  const ip = clientIp(c);
  if (ip && !(await c.env.RL_AUTH.limit({ key: `client-errors:${ip}` })).success) {
    throw new AppError("rate_limited", "Too many error reports.");
  }
  const raw = await limitedBody(c, MAX_CLIENT_ERROR_BYTES, "Error report too large");
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw new AppError("bad_request", "Invalid JSON");
  }
  const r = parse(report, json);
  const page = redactPageUrl(r.url);
  console.error(
    JSON.stringify({
      type: "client_error",
      kind: r.kind,
      message: scrub(r.message, 500),
      stack: r.stack ? scrub(r.stack, 4000) : undefined,
      page,
      build: r.build,
      user_agent: (c.req.header("user-agent") ?? "").slice(0, 200),
      request_id: c.get("requestId"),
    }),
  );
  try {
    c.env.METRICS?.writeDataPoint({ blobs: ["client_error", r.kind, page], doubles: [1], indexes: ["client_error"] });
  } catch {
    // Metrics must never break a request.
  }
  return c.body(null, 204);
});
