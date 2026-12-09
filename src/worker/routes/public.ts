import { Hono } from "hono";
import { unsubscribeHeaders, unsubscribePage } from "./auth";
import { z } from "zod";
import { publicBookingSubmitInput, publicQuoteDecisionInput } from "../../shared/extras";
import { parseNotifyPrefs } from "../../shared/schema";
import { dispatchChatAlerts } from "../lib/chat-alerts";
import { type AppEnv, type Ctx, clientIp, jsonBody, parse, workspaceStub } from "../lib/context";
import { TRANSPARENT_GIF_BYTES } from "../lib/email-tracking";
import { AppError } from "../lib/errors";
import { buildIcsFeed, type CalendarEvent } from "../lib/ics";
import { emailsOff, sendActionEmail, sendMail } from "../lib/mail";
import { isSafeOutboundUrl } from "../lib/net";
import { sha256, escapeHtml } from "../lib/util";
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

async function throttleMiss(c: Ctx): Promise<never> {
  const ip = clientIp(c);
  if (ip && !(await c.env.RL_AUTH.limit({ key: `pub404:${ip}` })).success) {
    throw new AppError("rate_limited", "Too many requests. Try again in a minute.");
  }
  throw new AppError("not_found", "Not found");
}

// ------------------------------------------------------------------ public shareable quotes

publicRoutes.get("/quotes/:wid/:token", async (c) => {
  const ws = await resolveWorkspace(c, c.req.param("wid"));
  const hash = await sha256(validToken(c.req.param("token")));
  const quote = await workspaceStub(c.env, ws.id).getPublicQuote(hash);
  if (!quote) await throttleMiss(c);
  return c.json({
    workspace_name: ws.name,
    quote,
    turnstile_site_key: c.env.TURNSTILE_SITE_KEY || "",
  });
});

publicRoutes.post("/quotes/:wid/:token/:decision{accept|decline}", async (c) => {
  const ws = await resolveWorkspace(c, c.req.param("wid"));
  const hash = await sha256(validToken(c.req.param("token")));
  const ip = clientIp(c);
  const rl = await c.env.RL_AUTH.limit({ key: `quote:${ip}` });
  if (!rl.success) throw new AppError("rate_limited", "Too many attempts. Wait a minute and try again.");

  const decision = c.req.param("decision") === "accept" ? "accepted" : "declined";
  const input = parse(publicQuoteDecisionInput, await jsonBody(c, 220_000));
  await verifyTurnstile(c.env, input.turnstile_token, ip);
  const result = (await workspaceStub(c.env, ws.id).decidePublicQuote(hash, decision, {
    name: input.name,
    email: input.email || null,
    note: input.note || null,
    ip,
    signature_type: input.signature_type ?? null,
    signature_data: input.signature_data ?? null,
  })) as unknown as { quote: Record<string, unknown>; notify_user_id: string | null };

  const q = result.quote;
  const doStub = workspaceStub(c.env, ws.id);
  if (result.notify_user_id) {
    await doStub.createNotification({
      user_id: result.notify_user_id,
      type: `quote_${decision}`,
      title: `Quote Q-${q.number} ${decision}`,
      body: `${input.name}${input.note ? ` — "${input.note}"` : ""}`,
      link: `/w/${ws.id}/quotes/${q.id}`,
    });
    const owner = await c.env.DB.prepare(`SELECT email, notify_prefs FROM users WHERE id = ?`)
      .bind(result.notify_user_id)
      .first<{ email: string; notify_prefs: string | null }>();
    if (owner?.email && parseNotifyPrefs(owner.notify_prefs).quote_email) {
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
  if (decision === "accepted") {
    const amt =
      typeof q.total_minor === "number"
        ? new Intl.NumberFormat("en-US", { style: "currency", currency: String(q.currency ?? "USD") }).format(q.total_minor / 100)
        : "—";
    c.executionCtx.waitUntil(
      dispatchChatAlerts(c.env, ws.id, "quote_accepted", {
        title: `Quote Q-${q.number} accepted`,
        summary: `${input.name} accepted quote *Q-${q.number}*${q.title ? ` (${q.title})` : ""}.`,
        fields: [
          { label: "Total", value: amt },
          { label: "Accepted by", value: input.email ? `${input.name} (${input.email})` : input.name },
        ],
        url: `${c.env.APP_URL}/w/${ws.id}/quotes/${q.id}`,
      }),
    );
  }

  return c.json({ workspace_name: ws.name, quote: result.quote, turnstile_site_key: c.env.TURNSTILE_SITE_KEY || "" });
});

// ------------------------------------------------------------------ public web-to-lead forms

// ------------------------------------------------------------------ unsubscribe from sequence emails

/** Link in a sequence email: a confirm button (a GET changes nothing, so link scanners can't unsubscribe anyone). */
publicRoutes.get("/unsubscribe/:wid/:token", async (c) => {
  const ws = await resolveWorkspace(c, c.req.param("wid"));
  validToken(c.req.param("token"));
  return c.html(
    unsubscribePage(
      "Unsubscribe",
      `<h1>Stop emails from ${escapeHtml(ws.name)}?</h1><p>You won't get any more automated follow-up emails from ${escapeHtml(ws.name)}.</p><form method="post"><button type="submit">Unsubscribe</button></form>`,
    ),
    200,
    unsubscribeHeaders,
  );
});
/** Form submit, and mail apps' one-click unsubscribe (RFC 8058 POST). */
publicRoutes.post("/unsubscribe/:wid/:token", async (c) => {
  const ws = await resolveWorkspace(c, c.req.param("wid"));
  const ok = await workspaceStub(c.env, ws.id).unsubscribeByToken(validToken(c.req.param("token")));
  if (!ok) await throttleMiss(c);
  return c.html(
    unsubscribePage("Unsubscribed", `<h1>You're unsubscribed</h1><p>${escapeHtml(ws.name)} won't send you any more automated follow-up emails.</p>`),
    200,
    unsubscribeHeaders,
  );
});

publicRoutes.get("/forms/:wid/:token", async (c) => {
  const ws = await resolveWorkspace(c, c.req.param("wid"));
  const hash = await sha256(validToken(c.req.param("token")));
  const form = await workspaceStub(c.env, ws.id).getPublicLeadForm(hash);
  if (!form) await throttleMiss(c);
  // Embedded marketing forms are read-only schemas; cache briefly at the edge to avoid waking the DO on every view.
  c.header("cache-control", "public, max-age=60, stale-while-revalidate=300");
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
  const doStub = workspaceStub(c.env, ws.id);
  // A daily ceiling per workspace, so a form flood can't bury the CRM in fake leads.
  if (!(await doStub.reserveDaily("lead_forms"))) throw new AppError("rate_limited", "This form isn't accepting more submissions today. Please try again tomorrow.");
  const res = (await doStub.submitPublicLeadForm(hash, body.values)) as unknown as {
    person_id: string;
    deal_id: string | null;
    success_message: string;
    notify_user_id: string | null;
    form_name: string;
    lead_name: string;
    lead_email: string | null;
  };
  if (res.notify_user_id) {
    await doStub.createNotification({
      user_id: res.notify_user_id,
      type: "lead_submitted",
      title: `New lead: ${res.lead_name}`,
      body: `Submitted "${res.form_name}"${res.lead_email ? ` (${res.lead_email})` : ""}`,
      link: `/w/${ws.id}/people/${res.person_id}`,
    });
  }
  c.executionCtx.waitUntil(
    dispatchChatAlerts(c.env, ws.id, "lead_submitted", {
      title: `New lead from "${res.form_name}"`,
      summary: `*${res.lead_name}* submitted your web-to-lead form.`,
      fields: [
        { label: "Email", value: res.lead_email ?? "—" },
        { label: "Deal created", value: res.deal_id ? "Yes" : "No" },
      ],
      url: `${c.env.APP_URL}/w/${ws.id}/people/${res.person_id}`,
    }),
  );
  return c.json({ ok: true, message: res.success_message }, 201);
});

// ------------------------------------------------------------------ public meeting booking links

publicRoutes.get("/book/:wid/:token", async (c) => {
  const ws = await resolveWorkspace(c, c.req.param("wid"));
  const hash = await sha256(validToken(c.req.param("token")));
  const data = (await workspaceStub(c.env, ws.id).getPublicBookingLink(hash)) as unknown as {
    link: Record<string, unknown>;
    busy: { start_at: number; end_at: number }[];
  } | null;
  if (!data) return await throttleMiss(c);
  const host = await c.env.DB.prepare(`SELECT name, email FROM users WHERE id = ?`)
    .bind(String(data.link.host_user_id ?? ""))
    .first<{ name: string | null; email: string }>();
  c.header("cache-control", "public, max-age=30, stale-while-revalidate=120");
  return c.json({
    workspace_name: ws.name,
    host_name: host?.name ?? host?.email?.split("@")[0] ?? ws.name,
    link: { ...data.link, host_user_id: undefined },
    busy: data.busy,
    turnstile_site_key: c.env.TURNSTILE_SITE_KEY || "",
  });
});

publicRoutes.post("/book/:wid/:token/submit", async (c) => {
  const ws = await resolveWorkspace(c, c.req.param("wid"));
  const hash = await sha256(validToken(c.req.param("token")));
  const ip = clientIp(c);
  const rl = await c.env.RL_AUTH.limit({ key: `booking:${ip}` });
  if (!rl.success) throw new AppError("rate_limited", "Too many booking attempts. Try again in a minute.");

  const input = parse(publicBookingSubmitInput, await jsonBody(c, 20_000));
  if (input._hp && input._hp.trim().length > 0) {
    return c.json({ ok: true, booking: { start_at: input.start_at, end_at: input.start_at + 1_800_000 }, ics: "" });
  }
  await verifyTurnstile(c.env, input.turnstile_token, ip);

  const res = (await workspaceStub(c.env, ws.id).submitBooking(hash, input)) as unknown as {
    booking: { id: string; guest_name: string; guest_email: string; start_at: number; end_at: number; notes: string };
    link: { id: string; title: string; duration_min: number; location: string; timezone: string };
    person_id: string;
    deal_id: string | null;
    host_user_id: string;
  };
  const host = await c.env.DB.prepare(`SELECT name, email FROM users WHERE id = ?`)
    .bind(res.host_user_id)
    .first<{ name: string | null; email: string }>();

  const ics = buildIcsFeed(`${res.link.title} — ${ws.name}`, [
    {
      uid: `booking-${res.booking.id}@clearline`,
      summary: `${res.link.title} (${res.booking.guest_name} / ${host?.name ?? ws.name})`,
      description: [res.booking.notes ? `Notes: ${res.booking.notes}` : "", `Location: ${res.link.location}`].filter(Boolean).join("\n"),
      location: res.link.location,
      startMs: res.booking.start_at,
      endMs: res.booking.end_at,
    },
  ]);

  // In the link's time zone, which is what the guest picked from (e.g. "Tue, Mar 10, 9:00 AM CDT").
  const whenText = new Intl.DateTimeFormat("en-US", {
    timeZone: res.link.timezone || "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(res.booking.start_at));
  // Anyone can book with any address, so the guest's copy carries nothing they typed beyond their
  // first name (no notes: this must not work as a way to mail arbitrary text), and counts
  // against the workspace's daily email allowance. Past it the booking still stands, unconfirmed.
  const guestFirst = res.booking.guest_name.trim().split(/\s+/)[0]?.replace(/[^\p{L}\p{M}'-]/gu, "").slice(0, 40) || "there";
  const confirmGuest = !emailsOff(c.env) && (await workspaceStub(c.env, ws.id).reserveDaily("email"));
  c.executionCtx.waitUntil(
    Promise.allSettled([
      confirmGuest
        ? sendMail(c.env, {
            from: { email: c.env.MAIL_FROM, name: host?.name ?? ws.name },
            to: res.booking.guest_email,
            subject: `Confirmed: ${res.link.title} with ${host?.name ?? ws.name}`,
            text: `Hi ${guestFirst},\n\nYour ${res.link.duration_min}-minute meeting "${res.link.title}" is confirmed.\n\nWhen: ${whenText}\nWhere: ${res.link.location}\n\n— ${host?.name ?? ws.name} (${ws.name})`,
          })
        : Promise.resolve(),
      host?.email
        ? sendActionEmail(c.env, {
            to: host.email,
            subject: `New booking: ${res.booking.guest_name} (${res.link.title})`,
            intro: `${res.booking.guest_name} (${res.booking.guest_email}) booked "${res.link.title}" for ${whenText}.`,
            cta: "Open contact",
            url: `${c.env.APP_URL}/w/${ws.id}/people/${res.person_id}`,
          })
        : Promise.resolve(),
      dispatchChatAlerts(c.env, ws.id, "booking_created", {
        title: `Meeting booked: ${res.booking.guest_name}`,
        summary: `${res.booking.guest_name} booked *${res.link.title}* with ${host?.name ?? "team"}.`,
        fields: [
          { label: "When", value: whenText },
          { label: "Location", value: res.link.location },
        ],
        url: `${c.env.APP_URL}/w/${ws.id}/people/${res.person_id}`,
      }),
    ]),
  );

  // emailed: whether the guest's confirmation was sent (not with email off or past the day's allowance), so the page only promises one then
  return c.json({ ok: true, booking: res.booking, link: res.link, ics, emailed: confirmGuest }, 201);
});

// ------------------------------------------------------------------ private calendar feed (.ics)

publicRoutes.get("/cal/:wid/:tokenFile", async (c) => {
  const ws = await resolveWorkspace(c, c.req.param("wid"));
  const rawParam = c.req.param("tokenFile") ?? "";
  const token = rawParam.endsWith(".ics") ? rawParam.slice(0, -4) : rawParam;
  const hash = await sha256(validToken(token));
  // The feed stops when its owner leaves the workspace, and shows only what they may see there.
  const uid = await workspaceStub(c.env, ws.id).calendarTokenUser(hash);
  const role = uid
    ? await c.env.DB.prepare(`SELECT role FROM memberships WHERE workspace_id = ? AND user_id = ?`).bind(ws.id, uid).first<string>("role")
    : null;
  if (!uid || !role) return await throttleMiss(c);
  const data = (await workspaceStub(c.env, ws.id).calendarFeedData(hash, { userId: uid, isAdmin: role === "owner" || role === "admin" })) as unknown as {
    tasks: Record<string, unknown>[];
    deals: Record<string, unknown>[];
  } | null;
  if (!data) return await throttleMiss(c);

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

// ------------------------------------------------------------------ optional email open & click tracking

publicRoutes.get("/t/o/:wid/:token", async (c) => {
  const wid = c.req.param("wid");
  const token = c.req.param("token");
  if (wid && ID.test(wid) && token && TOKEN.test(token)) {
    const rl = await c.env.RL_SEARCH.limit({ key: `px:${clientIp(c)}` });
    if (rl.success) {
      const ws = await c.env.DB.prepare(`SELECT id FROM workspaces WHERE id = ?`).bind(wid).first<{ id: string }>();
      if (ws) {
        await workspaceStub(c.env, ws.id).recordEmailOpen(token).catch(() => {});
      }
    }
  }
  return new Response(TRANSPARENT_GIF_BYTES, {
    status: 200,
    headers: {
      "content-type": "image/gif",
      "cache-control": "no-store, no-cache, must-revalidate, max-age=0",
      pragma: "no-cache",
    },
  });
});

publicRoutes.get("/t/c/:wid/:token", async (c) => {
  const rl = await c.env.RL_SEARCH.limit({ key: `clk:${clientIp(c)}` });
  if (!rl.success) throw new AppError("rate_limited", "Too many requests. Try again in a moment.");
  const ws = await resolveWorkspace(c, c.req.param("wid"));
  const token = validToken(c.req.param("token"));
  const res = await workspaceStub(c.env, ws.id).recordEmailClick(token);
  if (!res || !isSafeOutboundUrl(res.target_url)) {
    return await throttleMiss(c);
  }
  return new Response(null, {
    status: 302,
    headers: {
      location: res.target_url,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
});

