import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { buildDigest, dueDigests, localTime, sendDigest, validTimeZone } from "../src/worker/digest";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

// 2026-12-01 13:30 UTC = 07:30 in Chicago (UTC-6), 08:30 in New York.
const NOW = Date.parse("2026-12-01T13:30:00Z");

function fakeMail(opts: { rejectHeaders?: boolean } = {}) {
  const sent: any[] = [];
  return {
    sent,
    env: {
      ...env,
      EMAIL: {
        send: async (m: any) => {
          if (opts.rejectHeaders && m.headers) throw new Error("custom header not allowed");
          sent.push(m);
          return { messageId: "x" };
        },
      },
    } as unknown as Env,
  };
}
const userId = async (email: string) => (await env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(email).first<{ id: string }>())!.id;

describe("timezones", () => {
  it("computes local date and hour", () => {
    expect(localTime(NOW, "America/Chicago")).toEqual({ date: "2026-12-01", hour: 7 });
    expect(localTime(NOW, "America/New_York")).toEqual({ date: "2026-12-01", hour: 8 });
    expect(localTime(NOW, "Asia/Tokyo")).toEqual({ date: "2026-12-01", hour: 22 });
    expect(validTimeZone("Europe/Berlin")).toBe(true);
    expect(validTimeZone("Mars/Olympus")).toBe(false);
    expect(validTimeZone("'; DROP TABLE users")).toBe(false);
  });
});

describe("daily summary", () => {
  let s: Session;
  let wid: string;
  beforeAll(async () => {
    s = await signIn(uniqueEmail("digest"));
    wid = await createWorkspace(s, "Digest Co");
  });

  it("saves timezone and the on/off choice, and shows them in /me", async () => {
    expect((await api("/me/preferences", { method: "PATCH", body: { timezone: "Nowhere/Land" }, session: s })).status).toBe(422);
    expect((await api("/me/preferences", { method: "PATCH", body: { timezone: "America/Chicago" }, session: s })).status).toBe(200);
    const me = (await api("/me", { session: s })).json.user;
    expect(me).toMatchObject({ timezone: "America/Chicago", digest: true });
  });

  it("picks users at 7am their time who haven't had today's summary", async () => {
    const ny = await signIn(uniqueEmail("digest-ny"));
    await api("/me/preferences", { method: "PATCH", body: { timezone: "America/New_York" }, session: ny });
    const off = await signIn(uniqueEmail("digest-off"));
    await api("/me/preferences", { method: "PATCH", body: { timezone: "America/Chicago", digest: false }, session: off });
    const due = await dueDigests(env, NOW);
    const ids = due.map((d) => d.user_id);
    const me = await userId(s.email);
    expect(ids).toContain(me);
    expect(ids).not.toContain(await userId(ny.email));
    expect(ids).not.toContain(await userId(off.email));
    expect(due.find((d) => d.user_id === me)?.date).toBe("2026-12-01");
  });

  it("sends one email with what needs doing, never twice for the same day", async () => {
    const uid = await userId(s.email);
    // Nothing to do yet: no email, but the day is used up.
    const quiet = fakeMail();
    expect(await sendDigest(quiet.env, uid, "2026-11-30")).toBe("empty");
    expect(quiet.sent).toEqual([]);

    await api(`/w/${wid}/tasks`, { body: { title: "Call <Acme> back", due_at: Date.now() - 3 * 86_400_000, assignee_id: uid }, session: s });
    await api(`/w/${wid}/deals`, { body: { name: "Closing deal", close_date: new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10), amount_minor: 1_250_000, owner_id: uid }, session: s });
    const mail = fakeMail();
    expect(await sendDigest(mail.env, uid, "2026-12-01")).toBe("sent");
    expect(mail.sent).toHaveLength(1);
    const m = mail.sent[0];
    expect(m.to).toBe(s.email);
    expect(m.subject).toBe("Today: 1 task, 1 closing soon");
    expect(m.text).toContain("Overdue tasks:\n- Call <Acme> back");
    expect(m.text).toMatch(/Closing deal — \d{4}-\d{2}-\d{2} \(\$12,500\)/);
    expect(m.html).toContain("Call &#60;Acme&#62; back");
    expect(m.html).not.toContain("<Acme>");
    expect(m.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(m.headers["List-Unsubscribe"]).toMatch(/^<https?:\/\/.+\/api\/digest\/unsubscribe\?u=.+&t=.+>$/);

    expect(await sendDigest(mail.env, uid, "2026-12-01")).toBe("skipped");
    expect(mail.sent).toHaveLength(1);
    expect((await dueDigests(env, NOW)).map((d) => d.user_id)).not.toContain(uid);
  });

  it("still sends if the mail service refuses custom headers", async () => {
    const uid = await userId(s.email);
    const mail = fakeMail({ rejectHeaders: true });
    expect(await sendDigest(mail.env, uid, "2026-12-02")).toBe("sent");
    expect(mail.sent[0].headers).toBeUndefined();
    expect(mail.sent[0].text).toContain("Unsubscribe: ");
  });

  it("unsubscribes with one click, but never from a plain link visit", async () => {
    const uid = await userId(s.email);
    const token = (await env.DB.prepare(`SELECT unsubscribe_token FROM users WHERE id = ?`).bind(uid).first<{ unsubscribe_token: string }>())!.unsubscribe_token;
    const url = `${ORIGIN}/api/digest/unsubscribe?u=${uid}&t=${token}`;
    const page = await exports.default.fetch(url);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<form method="post"');
    expect((await api("/me", { session: s })).json.user.digest).toBe(true); // GET changed nothing

    const bad = await exports.default.fetch(`${ORIGIN}/api/digest/unsubscribe?u=${uid}&t=${"x".repeat(32)}`, { method: "POST" });
    expect(bad.status).toBe(400);
    // Mail apps POST without Origin or cookies (RFC 8058).
    const ok = await exports.default.fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
    expect(ok.status).toBe(200);
    expect((await api("/me", { session: s })).json.user.digest).toBe(false);
    expect((await dueDigests(env, Date.parse("2026-12-05T13:30:00Z"))).map((d) => d.user_id)).not.toContain(uid);
  });

  it("caps long lists and skips empty workspaces", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, title: `Task ${i}`, due_at: 0 }));
    const out = buildDigest("https://crm.example", "Ada Lovelace", [
      { workspace: { id: "W1", name: "Busy" }, today: { overdue: many, due_today: [], closing_soon: [], gone_quiet: [] } },
      { workspace: { id: "W2", name: "Idle" }, today: { overdue: [], due_today: [], closing_soon: [], gone_quiet: [] } },
    ], "https://crm.example/unsub");
    expect(out!.text.startsWith("Good morning Ada.")).toBe(true);
    expect(out!.text).toContain("- and 4 more");
    expect(out!.text).not.toContain("Idle");
    expect(buildDigest("https://crm.example", null, [], "u")).toBeNull();
  });
});
