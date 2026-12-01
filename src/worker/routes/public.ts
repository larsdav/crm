import { Hono } from "hono";
import { z } from "zod";
import { publicQuoteDecisionInput } from "../../shared/extras";
import { type AppEnv, type Ctx, clientIp, jsonBody, parse, workspaceStub } from "../lib/context";
import { AppError } from "../lib/errors";
import { buildIcsFeed, type CalendarEvent } from "../lib/ics";
import { sendActionEmail } from "../lib/mail";
import { sha256 } from "../lib/util";
import { verifyTurnstile } from "./auth";

/**
 * Unauthenticated token-gated public endpoints, mounted at /api/public:
 * - Shareable quotes (view + accept/decline)
 * - Web-to-lead capture forms (read schema + submit)
 * - Private user calendar (.ics) subscriptions
 *
 * Every handler validates :wid as a ULID and checks D1 `workspaces` before
 * contacting a Durable Object so invalid/deleted workspace IDs can't wake DOs.
 */
export const publicRoutes = new Hono<AppEnv>();

const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const TOKEN = /^[A-Za-z0-9_-]{16,120}$/;

async function resolveWorkspace(c: Ctx, wid: string | undefined): Promise<{ id: string; name: string }> {
  if (!wid || !ID.test(wid)) throw new AppError("not_found", "Not found");
  const ws = await c.env.DB.prepare(`SELECT id, name FROM workspaces WHERE id = ?`).bind(wid).first<{ id: string; name: string }>();
  if (!ws) throw new AppError("not_found", "Not found");
  return ws;
}

function validToken(token: string | undefined): string {
  if (!token || !TOKEN.test(token)) throw new AppError("not_found", "Not found");
  return token;
}

// ------------------------------------------------------------------ public shareable quotes

publicRoutes.get("/quotes/:wid/:token", async (c) => {
  const ws = await resolveWorkspace(c, c.req.param("wid"));
  const hash = await sha256(validToken(c.req.param("token")));
  const quote = await workspaceStub(c.env, ws.id).getPublicQuote(hash);
  if (!quote) throw new AppError("not_found", "Quote link not found or disabled");
  return c.json({ workspace_name: ws.name, quote });
});

publicRoutes.post("/quotes/:wid/:token/:decision{accept|decline}", async (c) => {
  const ws = await resolveWorkspace(c, c.req.param("wid"));
  const hash = await sha256(validToken(c.req.param("token")));
  const ip = clientIp(c);
  const rl = await c.env.RL_AUTH.limit({ key: `quote:${ip}` });
  if (!rl.success) throw new AppError("rate_limited", "Too many attempts. Wait a minute and try again.");

  const decision = c.req.param("decision") === "accept" ? "accepted" : "declined";
  const input = parse(publicQuoteDecisionInput, await jsonBody(c, 10_000));
  const result = (await workspaceStub(c.env, ws.id).decidePublicQuote(hash, decision, {
    name: input.name,
    email: input.email || null,
    note: input.note || null,
    ip,
  })) as unknown as { quote: Record<string, unknown>; notify_user_id: string | null };

  if (result.notify_user_id) {
    const owner = await c.env.DB.prepare(`SELECT email FROM users WHERE id = ?`).bind(result.notify_user_id).first<{ email: string }>();
    if (owner?.email) {
      const q = result.quote;
      const qUrl = `${c.env.APP_URL}/w/${ws.id}/quotes/${q.id}`;
      c.executionCtx.waitUntil(
        sendActionEmail(c.env, {
          to: owner.email,
          subject: `Quote Q-${q.number} ${decision} by ${input.name}`,
          intro: `${input.name}${input.email ? ` (${input.email})` : ""} ${decision} quote Q-${q.number}${q.title ? ` — ${q.title}` : ""}${input.note ? `. Note: "${input.note}"` : "."}`,
          cta: "Open quote",
          url: qUrl,
        }).catch((err) => console.error("quote notification email failed", err)),
      );
    }
  }

  return c.json({ workspace_name: ws.name, quote: result.quote });
});

// ------------------------------------------------------------------ public web-to-lead forms

publicRoutes.get("/forms/:wid/:token", async (c) => {
  const ws = await resolveWorkspace(c, c.req.param("wid"));
  const hash = await sha256(validToken(c.req.param("token")));
  const form = await workspaceStub(c.env, ws.id).getPublicLeadForm(hash);
  if (!form) throw new AppError("not_found", "Form not found or closed");
  return c.json({
    workspace_name: ws.name,
    form,
    turnstile_site_key: c.env.TURNSTILE_SITE_KEY || "",
  });
});

publicRoutes.post("/forms/:wid/:token/submit", async (c) => {
  const ws = await resolveWorkspace(c, c.req.param("wid"));
  const hash = await sha256(validToken(c.req.param("token")));
  const ip = clientIp(c);
  const rl = await c.env.RL_AUTH.limit({ key: `leadform:${ip}` });
  if (!rl.success) throw new AppError("rate_limited", "Too many submissions. Please try again in a minute.");

  const body = parse(
    z.object({
      values: z.record(z.string().max(40), z.string().max(4000)).default({}),
      turnstile_token: z.string().max(4096).optional(),
      _hp: z.string().max(200).optional(),
    }),
    await jsonBody(c, 50_000),
  );

  // Silent no-op if a bot fills the hidden honeypot field.
  if (body._hp && body._hp.trim().length > 0) {
    return c.json({ ok: true, message: "Thanks! We've received your message." });
  }

  await verifyTurnstile(c.env, body.turnstile_token, ip);
  const res = await workspaceStub(c.env, ws.id).submitPublicLeadForm(hash, body.values);
  return c.json({ ok: true, message: res.success_message }, 201);
});

// ------------------------------------------------------------------ private calendar feed (.ics)

publicRoutes.get("/cal/:wid/:tokenFile", async (c) => {
  const ws = await resolveWorkspace(c, c.req.param("wid"));
  const rawParam = c.req.param("tokenFile") ?? "";
  const token = rawParam.endsWith(".ics") ? rawParam.slice(0, -4) : rawParam;
  const hash = await sha256(validToken(token));
  const data = (await workspaceStub(c.env, ws.id).calendarFeedData(hash)) as unknown as {
    tasks: Record<string, unknown>[];
    deals: Record<string, unknown>[];
  } | null;
  if (!data) throw new AppError("not_found", "Calendar feed not found");

  const events: CalendarEvent[] = [];
  for (const t of data.tasks) {
    if (typeof t.due_at !== "number") continue;
    events.push({
      uid: `task-${t.id}@clearline`,
      summary: `Task: ${String(t.title ?? "")}`,
      description: t.notes ? String(t.notes) : undefined,
      startMs: t.due_at,
      url: `${c.env.APP_URL}/w/${ws.id}/tasks`,
      updatedMs: typeof t.updated_at === "number" ? t.updated_at : undefined,
    });
  }
  for (const d of data.deals) {
    if (typeof d.close_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d.close_date)) continue;
    const amt =
      typeof d.amount_minor === "number" && d.amount_minor > 0
        ? new Intl.NumberFormat("en-US", { style: "currency", currency: String(d.currency ?? "USD") }).format(d.amount_minor / 100)
        : "";
    const parts = [d.company_name ? `Company: ${d.company_name}` : "", d.stage_name ? `Stage: ${d.stage_name}` : "", amt ? `Amount: ${amt}` : ""].filter(Boolean);
    events.push({
      uid: `deal-${d.id}@clearline`,
      summary: `Deal close: ${String(d.name ?? "")}`,
      description: parts.join(" · ") || undefined,
      allDayDate: d.close_date,
      url: `${c.env.APP_URL}/w/${ws.id}/deals/${d.id}`,
      updatedMs: typeof d.updated_at === "number" ? d.updated_at : undefined,
    });
  }

  const ics = buildIcsFeed(`${ws.name} — Clearline`, events);
  return new Response(ics, {
    status: 200,
    headers: {
      "content-type": "text/calendar; charset=utf-8",
      "content-disposition": `inline; filename="clearline-${ws.id.slice(0, 8)}.ics"`,
      "cache-control": "private, max-age=300",
    },
  });
});
