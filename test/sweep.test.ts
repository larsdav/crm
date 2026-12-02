/**
 * Regression tests for the December 2026 bug and security sweep: one per fix.
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { neutralizeFormula } from "../src/shared/csv-safe";
import { isValidSlot, slotStarts } from "../src/shared/booking";
import { handleInboundEmail } from "../src/worker/email/inbound";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let ownerId: string;
let member: Session;
let memberId: string;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;
const stub = () => env.WORKSPACE.getByName(wid);

async function join(email: string, role: "admin" | "member" | "viewer") {
  const inv = await api(w("/invites"), { body: { email, role }, session: owner });
  expect(inv.status).toBe(201);
  const session = await signIn(email);
  await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session });
  return { session, id: (await api("/me", { session })).json.user.id as string };
}

beforeAll(async () => {
  owner = await signIn(uniqueEmail("sweep-owner"));
  ownerId = (await api("/me", { session: owner })).json.user.id;
  wid = await createWorkspace(owner, "Sweep Co");
  const m = await join(uniqueEmail("sweep-member"), "member");
  member = m.session;
  memberId = m.id;
});
afterEach(() => vi.restoreAllMocks());

describe("sign-in codes", () => {
  it("only the newest code works, and wrong guesses are capped per email per hour", async () => {
    const email = uniqueEmail("codes");
    const ip = { "cf-connecting-ip": "198.51.100.7" };
    const first = (await api("/auth/magic-link", { body: { email }, headers: ip })).json.dev_code as string;
    const second = (await api("/auth/magic-link", { body: { email }, headers: { "cf-connecting-ip": "198.51.100.8" } })).json.dev_code as string;
    if (first !== second) {
      expect((await api("/auth/verify-code", { body: { email, code: first }, headers: { "cf-connecting-ip": "198.51.100.9" } })).status).toBe(401);
    }
    // Ten wrong guesses this hour (recorded directly: the per-minute limiter would stop a test that guessed this fast).
    await env.DB.prepare(`UPDATE login_tokens SET code_attempts = 5 WHERE email = ?`).bind(email).run();
    const locked = await api("/auth/verify-code", { body: { email, code: second }, headers: { "cf-connecting-ip": "198.51.100.60" } });
    expect(locked.status).toBe(429);
    expect(locked.json.detail).toMatch(/sign-in link/);
  });
});

describe("outbound email limits", () => {
  it("scheduled reports go to workspace members only, and only their owner (or an admin) changes them", async () => {
    const report = (await api(w("/reports"), { body: { name: "Pipeline", spec: { object: "deals" } }, session: member })).json;
    const base = { report_id: report.id, name: "Weekly", cadence: "weekly", day_of_week: 1, hour_utc: 9 };
    const outside = await api(w("/report-schedules"), { body: { ...base, recipients: ["stranger@elsewhere.example"] }, session: member });
    expect(outside.status).toBe(422);
    expect(outside.json.detail).toMatch(/members of this workspace/);
    const ok = await api(w("/report-schedules"), { body: { ...base, recipients: [member.email] }, session: member });
    expect(ok.status).toBe(201);
    const other = await join(uniqueEmail("sweep-other"), "member");
    expect((await api(w(`/report-schedules/${ok.json.id}`), { method: "PATCH", body: { name: "Hijacked" }, session: other.session })).status).toBe(403);
    expect((await api(w(`/report-schedules/${ok.json.id}`), { method: "PATCH", body: { name: "Renamed" }, session: owner })).status).toBe(200);
  });

  it("API keys can't send scheduled reports on someone's behalf", async () => {
    const key = (await api(w("/api-keys"), { body: { name: "Robot", role: "member" }, session: owner })).json.key;
    const report = (await api(w("/reports"), { body: { name: "R", spec: { object: "deals" } }, session: owner })).json;
    const sched = (await api(w("/report-schedules"), { body: { report_id: report.id, name: "Daily", cadence: "daily", hour_utc: 9, recipients: [owner.email] }, session: owner })).json;
    const res = await exports.default.fetch(`${ORIGIN}/api${w(`/report-schedules/${sched.id}/send-now`)}`, { method: "POST", headers: { authorization: `Bearer ${key}` } });
    expect(res.status).toBe(403);
  });
});

describe("owner-only visibility", () => {
  it("hides other reps' deals and quotes from a member everywhere, not just on the record page", async () => {
    expect((await api(w("/visibility-settings"), { method: "PUT", body: { visibility_mode: "owner_only" }, session: owner })).status).toBe(200);
    try {
      const co = (await api(w("/companies"), { body: { name: "Shared Account", owner_id: memberId }, session: owner })).json;
      const theirs = (await api(w("/deals"), { body: { name: "Owner's big deal", company_id: co.id, owner_id: ownerId, amount_minor: 900_000_00 }, session: owner })).json;
      const mine = (await api(w("/deals"), { body: { name: "Member's deal", company_id: co.id, owner_id: memberId }, session: owner })).json;
      const quote = (await api(w("/quotes"), { body: { deal_id: theirs.id, lines: [{ name: "X", quantity_milli: 1000, unit_price_minor: 100, discount_bp: 0 }] }, session: owner })).json;

      // The company is the member's, but the owner's deal on it isn't.
      const page = (await api(w(`/companies/${co.id}`), { session: member })).json;
      expect(page.related.deals.map((d: any) => d.id)).toEqual([mine.id]);
      // Quotes on someone else's deal: not listed, not readable, no PDF, no new quotes on it.
      expect((await api(w("/quotes"), { session: member })).json.items.map((q: any) => q.id)).not.toContain(quote.id);
      expect((await api(w(`/quotes/${quote.id}`), { session: member })).status).toBe(403);
      expect((await api(w(`/quotes/${quote.id}/preview`), { session: member })).status).toBe(403);
      expect((await api(w("/quotes"), { body: { deal_id: theirs.id, lines: [] }, session: member })).status).toBe(403);
      // Dashboard and reports count only the member's own deals.
      const dash = (await api(w("/dashboard"), { session: member })).json;
      expect(JSON.stringify(dash)).not.toContain("Owner's big deal");
      const rep = (await api(w("/reports/run"), { body: { spec: { object: "deals" } }, session: member })).json;
      expect(rep.total.count).toBe(1);
      // Admins still see everything.
      expect((await api(w(`/quotes/${quote.id}`), { session: owner })).status).toBe(200);
    } finally {
      await api(w("/visibility-settings"), { method: "PUT", body: { visibility_mode: "workspace" }, session: owner });
    }
  });
});

describe("public quote links", () => {
  async function sharedQuote(validUntil: string | null) {
    const deal = (await api(w("/deals"), { body: { name: `Quote deal ${Math.random()}` }, session: owner })).json;
    const q = (await api(w("/quotes"), { body: { deal_id: deal.id, valid_until: validUntil, lines: [{ name: "Seat", quantity_milli: 1000, unit_price_minor: 100_00, discount_bp: 0 }] }, session: owner })).json;
    const token = (await api(w(`/quotes/${q.id}/share`), { method: "POST", session: owner })).json.token as string;
    return { q, token };
  }

  it("an expired quote can't be accepted, and the page says why", async () => {
    const { token } = await sharedQuote("2020-01-01");
    expect((await api(`/public/quotes/${wid}/${token}`)).json.quote.unavailable).toMatch(/expired/);
    const acc = await api(`/public/quotes/${wid}/${token}/accept`, { body: { name: "Late Buyer" } });
    expect(acc.status).toBe(409);
  });

  it("a new revision turns off the old revision's link", async () => {
    const { q, token } = await sharedQuote(null);
    expect((await api(w(`/quotes/${q.id}/revise`), { method: "POST", session: owner })).status).toBe(201);
    expect((await api(`/public/quotes/${wid}/${token}/accept`, { body: { name: "Old Link" } })).status).toBe(404);
  });
});

describe("inbound email", () => {
  it("rejects mail whose From header isn't the member, even when DKIM passes for the shared provider", async () => {
    const me = await api("/me", { session: owner });
    const inbound = me.json.workspaces.find((x: any) => x.id === wid).inbound_address as string;
    let rejected: string | null = null;
    const raw = [`From: attacker@${owner.email.split("@")[1]}`, `To: ${inbound}`, "Subject: Forged", "Message-ID: <forged-hdr@evil>", "", "x"].join("\r\n");
    const bytes = new TextEncoder().encode(raw);
    const domain = owner.email.split("@")[1];
    await handleInboundEmail(
      {
        from: owner.email, // envelope claims the member
        to: inbound,
        raw: new Response(bytes).body!,
        rawSize: bytes.length,
        headers: new Headers({ "authentication-results": `mx.cloudflare.net; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}` }),
        setReject: (r: string) => (rejected = r),
      } as unknown as ForwardableEmailMessage,
      env,
    );
    expect(rejected).toMatch(/not allowed/);
  });
});

describe("booking links", () => {
  it("accept only the link's own slots, in its time zone (including daylight saving)", async () => {
    const rules = { days_of_week: [1, 2, 3, 4, 5], start_hour: 9, end_hour: 17, duration_min: 30, timezone: "America/Chicago" };
    expect(isValidSlot(rules, Date.UTC(2026, 2, 6, 15, 0))).toBe(true); // Fri 9:00 CST
    expect(isValidSlot(rules, Date.UTC(2026, 2, 9, 14, 0))).toBe(true); // Mon 9:00 CDT
    expect(isValidSlot(rules, Date.UTC(2026, 2, 9, 8, 0))).toBe(false); // 3am
    expect(isValidSlot(rules, Date.UTC(2026, 2, 8, 15, 0))).toBe(false); // Sunday
    expect(isValidSlot(rules, Date.UTC(2026, 2, 9, 14, 10))).toBe(false); // off the grid
    expect(slotStarts(rules, Date.UTC(2026, 2, 6, 12), 1)).toHaveLength(16);

    const link = (
      await api(w("/booking-links"), {
        body: { name: "Intro", title: "Intro call", duration_min: 30, days_of_week: [0, 1, 2, 3, 4, 5, 6], start_hour: 9, end_hour: 17, timezone: "UTC", location: "Zoom" },
        session: owner,
      })
    ).json;
    const day = new Date(Date.now() + 2 * 86_400_000);
    day.setUTCHours(3, 0, 0, 0);
    const bad = await api(`/public/book/${wid}/${link.token}/submit`, { body: { name: "Night Owl", email: "owl@example.org", start_at: day.getTime() } });
    expect(bad.status).toBe(422);
    day.setUTCHours(9, 30, 0, 0);
    expect((await api(`/public/book/${wid}/${link.token}/submit`, { body: { name: "Day Person", email: "day@example.org", start_at: day.getTime() } })).status).toBe(201);
    // Another member can't repoint someone's booking link.
    expect((await api(w(`/booking-links/${link.id}`), { method: "PATCH", body: { location: "https://evil.example" }, session: member })).status).toBe(403);
  });
});

describe("sequences", () => {
  async function enrolled(email: string) {
    const person = (await api(w("/people"), { body: { first_name: "Pat", email }, session: owner })).json.id as string;
    const seq = (await api(w("/sequences"), { body: { name: `Seq ${email}`, steps: [{ delay_days: 0, subject: "Hi", body: "Hello" }, { delay_days: 2, subject: "Again", body: "Hello again" }] }, session: owner })).json;
    const enr = (await api(w(`/sequences/${seq.id}/enroll`), { body: { person_id: person }, session: owner })).json;
    return { person, enrollment: enr.id as string };
  }

  it("a step is claimed before sending: two senders can't both send it", async () => {
    const { enrollment } = await enrolled(uniqueEmail("claim"));
    const a = await stub().claimNextSequenceStep(enrollment);
    expect(a.step_index).toBe(0);
    const b = await stub().claimNextSequenceStep(enrollment);
    expect(b.step_index).toBe(1); // the next step, never step 0 again
    await stub().releaseSequenceStep(enrollment, 1);
    expect((await stub().claimNextSequenceStep(enrollment)).step_index).toBe(1);
  });

  it("emails carry one-click unsubscribe; unsubscribing stops every sequence for that address", async () => {
    const email = uniqueEmail("unsub");
    const { person, enrollment } = await enrolled(email);
    const sent: any[] = [];
    vi.spyOn(env.EMAIL, "send").mockImplementation(async (m: any) => {
      sent.push(m);
      return { messageId: "<m@test>" } as any;
    });
    expect((await api(w(`/sequences/enrollments/${enrollment}/send-next`), { method: "POST", session: owner })).status).toBe(200);
    const msg = sent[0];
    const url = /<([^>]+)>/.exec(msg.headers["List-Unsubscribe"])![1];
    expect(msg.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(msg.text).toContain(url);

    const path = new URL(url).pathname;
    expect((await exports.default.fetch(`${ORIGIN}${path}`)).status).toBe(200); // a GET changes nothing
    expect((await api(`/people/${person}`.replace(/^/, `/w/${wid}`), { session: owner })).json.email_unsubscribed).toBe(false);
    const post = await exports.default.fetch(`${ORIGIN}${path}`, { method: "POST", body: "List-Unsubscribe=One-Click", headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(post.status).toBe(200);
    expect((await api(w(`/people/${person}`), { session: owner })).json.email_unsubscribed).toBe(true);
    expect((await api(w(`/sequences/enrollments/${enrollment}/send-next`), { method: "POST", session: owner })).status).toBe(409);
    const again = (await api(w("/sequences"), { body: { name: "Another", steps: [{ delay_days: 0, subject: "x", body: "y" }] }, session: owner })).json;
    expect((await api(w(`/sequences/${again.id}/enroll`), { body: { person_id: person }, session: owner })).status).toBe(422);
  });
});

describe("merging duplicates", () => {
  it("moves tags, deal contacts and attachments to the record that's kept", async () => {
    const tag = (await api(w("/tags"), { body: { name: `VIP ${Date.now()}` }, session: owner })).json;
    const keep = (await api(w("/people"), { body: { first_name: "Dana", last_name: "Keep" }, session: owner })).json;
    const dupe = (await api(w("/people"), { body: { first_name: "Dana", last_name: "Dupe", email: uniqueEmail("dupe") }, session: owner })).json;
    const deal = (await api(w("/deals"), { body: { name: "Merge deal" }, session: owner })).json;
    await api(w(`/deals/${deal.id}/contacts`), { body: { person_id: dupe.id, role: "Champion" }, session: owner });
    await api(w(`/people/${dupe.id}/tags`), { method: "PUT", body: { tag_ids: [tag.id] }, session: owner });
    const merged = await api(w(`/people/${keep.id}/merge`), { body: { duplicate_id: dupe.id }, session: owner });
    expect(merged.status).toBe(200);
    const after = (await api(w(`/people/${keep.id}`), { session: owner })).json;
    expect(after.tags.map((t: any) => t.id)).toContain(tag.id);
    expect((await api(w(`/deals/${deal.id}`), { session: owner })).json.related.contacts.map((c: any) => c.id)).toContain(keep.id);
  });
});

describe("CSV exports", () => {
  it("neutralize formulas but keep numbers and phone numbers exact", () => {
    expect(neutralizeFormula("=HYPERLINK(\"https://evil\")")).toBe("'=HYPERLINK(\"https://evil\")");
    expect(neutralizeFormula("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(neutralizeFormula("-2+3+cmd|' /C calc'!A0")).toMatch(/^'/);
    expect(neutralizeFormula("+15551234567")).toBe("+15551234567");
    expect(neutralizeFormula("-12.5")).toBe("-12.5");
    expect(neutralizeFormula("Acme")).toBe("Acme");
  });
});

describe("list paging", () => {
  it("pages through every record exactly once (seeking by cursor)", async () => {
    const rows = Array.from({ length: 130 }, (_, i) => ({ name: `Paged Co ${String(i).padStart(3, "0")}` }));
    expect((await api(w("/import/companies"), { body: { rows }, session: owner })).json.created).toBe(130);
    const seen: string[] = [];
    let cursor = "";
    for (let i = 0; i < 10; i++) {
      const page = (await api(w(`/companies?limit=50&sort=name_asc&q=Paged${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`), { session: owner })).json;
      seen.push(...page.items.map((x: any) => x.id));
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
    expect(seen.length).toBe(130);
    expect(new Set(seen).size).toBe(130);
  });
});
