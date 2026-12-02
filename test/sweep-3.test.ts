/**
 * Reliability follow-ups: bounced addresses, backup retention and health, erasure clean-up that
 * outlives the queue, automations that resume after a partial failure, report time zones,
 * background AI that can't double up, and notifications that are pruned.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { isScheduleDue } from "../src/worker/lib/report-scheduler";
import { api, createWorkspace, type Session, signIn, uniqueEmail } from "./helpers";

let s: Session;
let userId: string;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;
const stub = () => env.WORKSPACE.getByName(wid);

beforeAll(async () => {
  s = await signIn(uniqueEmail("sweep3"));
  userId = (await api("/me", { session: s })).json.user.id;
  wid = await createWorkspace(s, "Sweep Three Co");
});
afterEach(() => vi.restoreAllMocks());

describe("bounced addresses", () => {
  it("a refused address pauses the sequence, says why, and isn't retried", async () => {
    const person = (await api(w("/people"), { body: { first_name: "Bo", email: "bounces@nowhere.example" }, session: s })).json;
    const seq = (await api(w("/sequences"), { body: { name: "Bounce seq", steps: [{ delay_days: 0, subject: "Hi", body: "Hello" }, { delay_days: 1, subject: "Again", body: "Hi" }] }, session: s })).json;
    const enr = (await api(w(`/sequences/${seq.id}/enroll`), { body: { person_id: person.id }, session: s })).json;
    vi.spyOn(env.EMAIL, "send").mockRejectedValue(Object.assign(new Error("Suppressed"), { code: "E_RECIPIENT_SUPPRESSED" }));
    const res = await api(w(`/sequences/enrollments/${enr.id}/send-next`), { method: "POST", session: s });
    expect(res.status).toBe(422);
    expect(res.json.detail).toMatch(/bounced or reported spam/);
    const page = (await api(w(`/people/${person.id}`), { session: s })).json;
    expect(page.email_blocked).toBe("bounced");
    const enrollments = (await api(w(`/people/${person.id}/enrollments`), { session: s })).json.items;
    expect(enrollments[0].status).toBe("paused");
    // A one-off email gets the same clear answer.
    const one = await api(w("/emails"), { body: { person_id: person.id, subject: "x", body: "y" }, session: s });
    expect([404, 422]).toContain(one.status);
  });
});

describe("backups", () => {
  it("retention never deletes the newest seven good backups, however old", async () => {
    const day = 86_400_000;
    const old = Date.now() - 60 * day;
    await runInDurableObject(stub(), (_i, state) => {
      for (let i = 0; i < 9; i++) {
        state.storage.sql.exec(
          `INSERT INTO exports (id, kind, status, r2_prefix, created_at, finished_at) VALUES (?, 'backup', ?, ?, ?, ?)`,
          `b${i}`,
          i === 8 ? "failed" : "done",
          `backups/x/${i}`,
          old + i * day,
          old + i * day,
        );
      }
    });
    const expired = (await stub().expiredJobs("backup", Date.now() - 30 * day, 7)) as { id: string }[];
    // Eight good ones (b0-b7): the newest seven stay, so only b0 goes, plus b8, which failed.
    expect(expired.map((j) => j.id).sort()).toEqual(["b0", "b8"]);
    const health = await stub().jobHealth("backup");
    expect(health.last_ok).toBe(old + 7 * day);
  });
});

describe("erasure clean-up", () => {
  it("is kept when the queue gives up, and handed back once", async () => {
    await stub().savePendingPurge(["emails/x/1.eml"], ["a:0"]);
    const taken = await stub().takePendingPurges();
    expect(taken).toEqual([{ r2_keys: ["emails/x/1.eml"], vector_ids: ["a:0"], created_at: expect.any(Number), requeued: 0 }]);
    expect(await stub().takePendingPurges()).toEqual([]);
  });
});

describe("delayed automations", () => {
  it("a retry resumes after the actions that already worked (no second task)", async () => {
    const auto = (
      await api(w("/automations"), {
        body: {
          name: "Two step",
          trigger: { type: "record_created", object_type: "deals" },
          delay_minutes: 60,
          actions: [
            { type: "create_task", title: "Follow up {{name}}", due_in_days: 1, assign_to: "owner" },
            { type: "notify_owner", subject: "New deal {{name}}", message: "Look" },
          ],
        },
        session: s,
      })
    ).json;
    expect(auto.id).toBeTruthy();
    const deal = (await api(w("/deals"), { body: { name: "Resume deal", owner_id: userId }, session: s })).json;
    const seq = await runInDurableObject(stub(), (_i, state) => Number(state.storage.sql.exec(`SELECT max(seq) AS s FROM events WHERE object_id = ? AND type = 'created'`, deal.id).one().s));
    const send = vi.spyOn(env.EMAIL, "send").mockImplementationOnce(async () => {
      throw new Error("mail server hiccup");
    });
    const failed = await stub()
      .runDelayedAutomation(auto.id, seq)
      .then(() => null, (e: unknown) => e);
    expect(String(failed)).toMatch(/hiccup/);
    send.mockResolvedValue({ messageId: "<ok@test>" } as never);
    expect(await stub().runDelayedAutomation(auto.id, seq)).toBe("done");
    expect(await stub().runDelayedAutomation(auto.id, seq)).toMatch(/already ran/);
    const tasks = (await api(w(`/deals/${deal.id}`), { session: s })).json.related.tasks.filter((t: any) => t.title === "Follow up Resume deal");
    expect(tasks).toHaveLength(1);
  });
});

describe("scheduled report time zones", () => {
  it("9am Monday in Chicago stays 9am Monday across the daylight-saving change", () => {
    const base = { enabled: true, cadence: "weekly" as const, day_of_week: 1, hour_utc: 9, last_sent_at: null, timezone: "America/Chicago" };
    expect(isScheduleDue(base, Date.UTC(2026, 2, 2, 15, 30))).toBe(true); // Mon 9:30 CST (UTC-6)
    expect(isScheduleDue(base, Date.UTC(2026, 2, 9, 14, 30))).toBe(true); // Mon 9:30 CDT (UTC-5)
    expect(isScheduleDue(base, Date.UTC(2026, 2, 9, 15, 30))).toBe(false); // 10:30 local
    expect(isScheduleDue({ ...base, timezone: "UTC" }, Date.UTC(2026, 2, 9, 9, 10))).toBe(true); // older schedules: UTC
  });

  it("rejects an unknown time zone", async () => {
    const report = (await api(w("/reports"), { body: { name: "R", spec: { object: "deals" } }, session: s })).json;
    const bad = await api(w("/report-schedules"), { body: { report_id: report.id, name: "x", cadence: "daily", hour_utc: 9, timezone: "Mars/Olympus", recipients: [s.email] }, session: s });
    expect(bad.status).toBe(422);
  });
});

describe("background AI", () => {
  it("adds an email's suggestions once, even if the job runs twice", async () => {
    const person = (await api(w("/people"), { body: { first_name: "Ai", email: "ai@buyer.example" }, session: s })).json;
    const note = (await api(w("/notes"), { body: { target_type: "people", target_id: person.id, body: "x", type: "note" }, session: s })).json;
    const ex = { contacts: [], tasks: [{ title: "Send pricing", due_in_days: 2 }] };
    expect(await stub().addSuggestions(note.id, ex)).toBe(1);
    expect(await stub().addSuggestions(note.id, ex)).toBe(0);
  });
});

describe("notifications", () => {
  it("are pruned: read ones after 30 days, unread after 90", async () => {
    const day = 86_400_000;
    const now = Date.now();
    await runInDurableObject(stub(), (_i, state) => {
      const add = (id: string, created: number, read: number | null) =>
        state.storage.sql.exec(`INSERT INTO notifications (id, user_id, type, title, body, created_at, read_at) VALUES (?, ?, 'x', 't', '', ?, ?)`, id, userId, created, read);
      add("n-read-old", now - 40 * day, now - 35 * day);
      add("n-unread-60", now - 60 * day, null);
      add("n-unread-100", now - 100 * day, null);
    });
    await stub().prune(now);
    const list = (await stub().listNotifications(userId, 100)) as unknown as { items: { id: string }[] };
    const ids = list.items.map((n) => n.id);
    expect(ids).toContain("n-unread-60");
    expect(ids).not.toContain("n-read-old");
    expect(ids).not.toContain("n-unread-100");
  });
});

describe("offline notes", () => {
  it("a note sent twice with the same client id (an offline retry) is added once", async () => {
    const person = (await api(w("/people"), { body: { first_name: "Twice" }, session: s })).json;
    const note = { target_type: "people", target_id: person.id, body: "Only once please", client_id: "abc123def456" };
    const a = await api(w("/notes"), { body: note, session: s });
    const b = await api(w("/notes"), { body: note, session: s });
    expect(a.json.id).toBe(b.json.id);
    const tl = (await api(w(`/people/${person.id}/timeline`), { session: s })).json.items.filter((x: any) => x.body === "Only once please");
    expect(tl).toHaveLength(1);
  });
});
