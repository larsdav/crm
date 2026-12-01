import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { buildChatAlertBody } from "../src/worker/lib/chat-alerts";
import { isWithinSendWindow, runWorkspaceSequences } from "../src/worker/lib/sequence-runner";
import { api, createWorkspace, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let teammate: Session;
let teammateId: string;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;

beforeAll(async () => {
  owner = await signIn(uniqueEmail("enh3-owner"));
  wid = await createWorkspace(owner, "Clearline Growth Co");
  const mateEmail = uniqueEmail("enh3-mate");
  const inv = await api(w("/invites"), { body: { email: mateEmail, role: "member" }, session: owner });
  teammate = await signIn(mateEmail);
  await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: teammate });
  const me = await api("/me", { session: teammate });
  teammateId = me.json.user.id;
});

describe("pipeline & stage editor", () => {
  it("renames pipeline, adds/reorders stages, sets rotting_days, and blocks deleting a stage with deals", async () => {
    const pipes = await api(w("/pipelines"), { session: owner });
    expect(pipes.status).toBe(200);
    const pipe = pipes.json.items[0];
    const openStages = pipe.stages.filter((s: { kind: string }) => s.kind === "open");
    const wonStage = pipe.stages.find((s: { kind: string }) => s.kind === "won");
    const lostStage = pipe.stages.find((s: { kind: string }) => s.kind === "lost");

    const dealRes = await api(w("/deals"), {
      body: { name: "Locked Stage Deal", pipeline_id: pipe.id, stage_id: openStages[0].id, amount_minor: 150000 },
      session: owner,
    });
    expect(dealRes.status).toBe(201);

    // Attempting to drop openStages[0] while it holds an active deal must return 409.
    const dropAttempt = await api(w(`/pipelines/${pipe.id}`), {
      method: "PATCH",
      body: {
        name: "Primary Sales",
        stages: [
          ...openStages.slice(1).map((s: { id: string; name: string; probability: number; kind: string }) => ({
            id: s.id,
            name: s.name,
            probability: s.probability,
            kind: s.kind,
            rotting_days: 14,
          })),
          { id: wonStage.id, name: wonStage.name, probability: 100, kind: "won", rotting_days: 0 },
          { id: lostStage.id, name: lostStage.name, probability: 0, kind: "lost", rotting_days: 0 },
        ],
      },
      session: owner,
    });
    expect(dropAttempt.status).toBe(409);

    // Valid edit: rename pipeline, set rotting_days=7 on first stage, add a new stage.
    const updated = await api(w(`/pipelines/${pipe.id}`), {
      method: "PATCH",
      body: {
        name: "Enterprise Sales",
        stages: [
          { id: openStages[0].id, name: "Discovery", probability: 15, kind: "open", rotting_days: 7 },
          ...openStages.slice(1).map((s: { id: string; name: string; probability: number; kind: string }) => ({
            id: s.id,
            name: s.name,
            probability: s.probability,
            kind: s.kind,
            rotting_days: 10,
          })),
          { name: "Legal Review", probability: 85, kind: "open", rotting_days: 5 },
          { id: wonStage.id, name: wonStage.name, probability: 100, kind: "won", rotting_days: 0 },
          { id: lostStage.id, name: lostStage.name, probability: 0, kind: "lost", rotting_days: 0 },
        ],
      },
      session: owner,
    });
    expect(updated.status).toBe(200);
    expect(updated.json.name).toBe("Enterprise Sales");
    const discovery = updated.json.stages.find((s: { id: string }) => s.id === openStages[0].id);
    expect(discovery.name).toBe("Discovery");
    expect(discovery.rotting_days).toBe(7);
    const legal = updated.json.stages.find((s: { name: string }) => s.name === "Legal Review");
    expect(legal).toBeTruthy();
    expect(legal.probability).toBe(85);
    expect(legal.rotting_days).toBe(5);
  });
});

describe("revenue goals & lost-reason analytics", () => {
  it("tracks goal attainment and lost-reason breakdown on the dashboard", async () => {
    const now = new Date();
    const monthPeriod = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;

    const goalRes = await api(w("/goals"), {
      body: { period: monthPeriod, currency: "USD", target_minor: 5_000_000 },
      session: owner,
    });
    expect(goalRes.status).toBe(201);

    const pipes = await api(w("/pipelines"), { session: owner });
    const pipe = pipes.json.items[0];
    const openStage = pipe.stages.find((s: { kind: string }) => s.kind === "open");
    const wonStage = pipe.stages.find((s: { kind: string }) => s.kind === "won");
    const lostStage = pipe.stages.find((s: { kind: string }) => s.kind === "lost");

    const todayIso = now.toISOString().slice(0, 10);
    await api(w("/deals"), {
      body: { name: "Won Big Deal", pipeline_id: pipe.id, stage_id: wonStage.id, amount_minor: 2_000_000 },
      session: owner,
    });
    await api(w("/deals"), {
      body: { name: "Open Weighted Deal", pipeline_id: pipe.id, stage_id: openStage.id, amount_minor: 1_000_000, close_date: todayIso },
      session: owner,
    });
    await api(w("/deals"), {
      body: { name: "Lost Price Deal", pipeline_id: pipe.id, stage_id: lostStage.id, amount_minor: 800_000, lost_reason: "Budget / Price" },
      session: owner,
    });
    await api(w("/deals"), {
      body: { name: "Lost Timing Deal", pipeline_id: pipe.id, stage_id: lostStage.id, amount_minor: 400_000, lost_reason: "Timing" },
      session: owner,
    });

    const dash = await api(w("/dashboard"), { session: owner });
    expect(dash.status).toBe(200);
    const goal = dash.json.goals.find((g: { period: string }) => g.period === monthPeriod);
    expect(goal).toBeTruthy();
    expect(goal.target_minor).toBe(5_000_000);
    expect(goal.won_minor).toBeGreaterThanOrEqual(2_000_000);
    expect(goal.weighted_open_minor).toBeGreaterThan(0);

    const reasons = dash.json.lost_reasons as { reason: string; count: number; amount: number }[];
    const priceRow = reasons.find((r) => r.reason === "Budget / Price");
    expect(priceRow).toBeTruthy();
    expect(priceRow!.count).toBeGreaterThanOrEqual(1);
    expect(priceRow!.amount).toBeGreaterThanOrEqual(800_000);

    const listGoals = await api(w("/goals"), { session: owner });
    expect(listGoals.status).toBe(200);
    expect(listGoals.json.items.some((g: { id: string }) => g.id === goalRes.json.id)).toBe(true);

    const delGoal = await api(w(`/goals/${goalRes.json.id}`), { method: "DELETE", session: owner });
    expect(delGoal.status).toBe(204);
  });
});

describe("automated sequence scheduling", () => {
  it("evaluates local send windows accurately across weekdays, weekends, and hours", () => {
    // 2026-07-08 is Wednesday; 15:00 UTC = 11:00 America/New_York
    const wedNoonEt = Date.UTC(2026, 6, 8, 15, 0, 0);
    const wedEveningEt = Date.UTC(2026, 6, 8, 23, 0, 0);
    // 2026-07-11 is Saturday; 15:00 UTC = 11:00 America/New_York
    const satNoonEt = Date.UTC(2026, 6, 11, 15, 0, 0);

    expect(isWithinSendWindow(wedNoonEt, { weekdays_only: true, send_start_hour: 9, send_end_hour: 17, timezone: "America/New_York" })).toBe(true);
    expect(isWithinSendWindow(wedEveningEt, { weekdays_only: true, send_start_hour: 9, send_end_hour: 17, timezone: "America/New_York" })).toBe(false);
    expect(isWithinSendWindow(satNoonEt, { weekdays_only: true, send_start_hour: 9, send_end_hour: 17, timezone: "America/New_York" })).toBe(false);
    expect(isWithinSendWindow(satNoonEt, { weekdays_only: false, send_start_hour: 9, send_end_hour: 17, timezone: "America/New_York" })).toBe(true);
  });

  it("auto-sends due sequence steps inside the configured window and advances enrollment", async () => {
    const person = (
      await api(w("/people"), {
        body: { first_name: "Auto", last_name: "Prospect", email: "auto-seq@example.com" },
        session: owner,
      })
    ).json;

    const seq = await api(w("/sequences"), {
      body: {
        name: "Auto Drip",
        auto_send: true,
        weekdays_only: true,
        send_start_hour: 9,
        send_end_hour: 18,
        timezone: "UTC",
        steps: [
          { delay_days: 0, subject: "Hi {{first_name}}", body: "Checking in on Clearline." },
          { delay_days: 3, subject: "Following up {{first_name}}", body: "Second note." },
        ],
      },
      session: owner,
    });
    expect(seq.status).toBe(201);
    expect(seq.json.auto_send).toBe(true);

    const enrolled = await api(w(`/sequences/${seq.json.id}/enroll`), {
      body: { person_id: person.id },
      session: owner,
    });
    expect(enrolled.status).toBe(201);

    // Pick the next Wednesday at 12:00 UTC in the future so next_send_at <= runAt and inside weekday 09-18 UTC.
    const future = new Date(Date.now() + 86_400_000);
    future.setUTCHours(12, 0, 0, 0);
    while (future.getUTCDay() !== 3) future.setUTCDate(future.getUTCDate() + 1);

    // Outside hours (03:00 UTC) must not send.
    const early = new Date(future.getTime());
    early.setUTCHours(3, 0, 0, 0);
    expect(await runWorkspaceSequences(env, wid, early.getTime())).toBe(0);

    // Inside hours (12:00 UTC) sends step 0 and advances enrollment to step 1.
    const sent = await runWorkspaceSequences(env, wid, future.getTime());
    expect(sent).toBe(1);

    const enrollments = await api(w(`/people/${person.id}/enrollments`), { session: owner });
    const row = enrollments.json.items.find((e: { id: string }) => e.id === enrolled.json.id);
    expect(row.current_step).toBe(1);
    expect(row.status).toBe("active");
  });
});

describe("meeting booking links", () => {
  it("creates a booking link, caches public GET, books a slot with .ics, and rejects double-booking", async () => {
    const created = await api(w("/booking-links"), {
      body: {
        name: "30-min Demo",
        title: "Clearline Product Demo",
        description: "Walk through your pipeline together.",
        duration_min: 30,
        days_of_week: [0, 1, 2, 3, 4, 5, 6],
        start_hour: 9,
        end_hour: 17,
        timezone: "UTC",
        location: "Google Meet",
        create_deal: true,
      },
      session: owner,
    });
    expect(created.status).toBe(201);
    expect(created.json.token).toBeTruthy();
    expect(created.json.url).toContain(`/book/${wid}/`);

    const pub = await api(`/public/book/${wid}/${created.json.token}`);
    expect(pub.status).toBe(200);
    expect(pub.headers.get("cache-control")).toContain("max-age=30");
    expect(pub.json.link.title).toBe("Clearline Product Demo");

    // Pick tomorrow at 10:00 UTC
    const slot = new Date(Date.now() + 2 * 86_400_000);
    slot.setUTCHours(10, 0, 0, 0);
    const startAt = slot.getTime();

    const booked = await api(`/public/book/${wid}/${created.json.token}/submit`, {
      body: {
        name: "Jamie Rivera",
        email: "jamie@booked.example",
        company: "Booked Corp",
        notes: "Interested in 15 seats",
        start_at: startAt,
      },
    });
    expect(booked.status).toBe(201);
    expect(booked.json.ok).toBe(true);
    expect(booked.json.ics).toContain("BEGIN:VCALENDAR");
    expect(booked.json.ics).toContain("Clearline Product Demo");

    // Double-booking the same slot returns 409.
    const conflict = await api(`/public/book/${wid}/${created.json.token}/submit`, {
      body: {
        name: "Second Guest",
        email: "second@booked.example",
        start_at: startAt,
      },
    });
    expect(conflict.status).toBe(409);

    // Contact was auto-created and host received an in-app notification.
    const people = await api(w("/people?q=jamie@booked.example"), { session: owner });
    expect(people.json.items.length).toBeGreaterThanOrEqual(1);

    const notifs = await api(w("/notifications"), { session: owner });
    expect(notifs.status).toBe(200);
    expect(notifs.json.items.some((n: { type: string }) => n.type === "booking_created")).toBe(true);
  });
});

describe("in-app notification center", () => {
  it("notifies teammates on task assignments and @mentions, and supports mark-read", async () => {
    const person = (
      await api(w("/people"), {
        body: { first_name: "Notif", last_name: "Contact" },
        session: owner,
      })
    ).json;

    // Assign task to teammate
    const task = await api(w("/tasks"), {
      body: { title: "Call Notif Contact", assignee_id: teammateId, person_id: person.id },
      session: owner,
    });
    expect(task.status).toBe(201);

    // Mention teammate in a note
    const note = await api(w("/notes"), {
      body: { target_type: "people", target_id: person.id, body: `Hey @${teammate.email} please follow up!` },
      session: owner,
    });
    expect(note.status).toBe(201);

    const list1 = await api(w("/notifications"), { session: teammate });
    expect(list1.status).toBe(200);
    expect(list1.json.unread_count).toBeGreaterThanOrEqual(2);
    const types = new Set(list1.json.items.map((n: { type: string }) => n.type));
    expect(types.has("task_assigned")).toBe(true);
    expect(types.has("mention")).toBe(true);

    // Mark single notification read
    const firstUnread = list1.json.items.find((n: { read_at: number | null }) => !n.read_at);
    const markOne = await api(w(`/notifications/${firstUnread.id}/read`), { method: "POST", session: teammate });
    expect(markOne.status).toBe(200);

    const list2 = await api(w("/notifications"), { session: teammate });
    expect(list2.json.unread_count).toBe(list1.json.unread_count - 1);

    // Mark all read
    const markAll = await api(w("/notifications/read"), { method: "POST", session: teammate });
    expect(markAll.status).toBe(200);

    const list3 = await api(w("/notifications"), { session: teammate });
    expect(list3.json.unread_count).toBe(0);
  });
});

describe("Slack & Microsoft Teams alerts", () => {
  it("formats Slack Block Kit and Teams MessageCard payloads", () => {
    const slack = buildChatAlertBody("slack", {
      title: "Deal won: Acme",
      summary: "$25,000 closed",
      fields: [{ label: "Amount", value: "$25,000" }],
      url: "https://app.clearline.example/deal/1",
    });
    expect(Array.isArray(slack.blocks)).toBe(true);
    expect((slack.blocks as { type: string }[]).some((b) => b.type === "header")).toBe(true);
    expect((slack.blocks as { type: string }[]).some((b) => b.type === "actions")).toBe(true);

    const teams = buildChatAlertBody("teams", {
      title: "Deal won: Acme",
      summary: "$25,000 closed",
      fields: [{ label: "Amount", value: "$25,000" }],
      url: "https://app.clearline.example/deal/1",
    });
    expect(teams["@type"]).toBe("MessageCard");
    expect(Array.isArray(teams.sections)).toBe(true);
    expect(Array.isArray(teams.potentialAction)).toBe(true);
  });

  it("blocks private/SSRF webhook URLs and supports CRUD for valid webhooks", async () => {
    const badLocal = await api(w("/chat-alerts"), {
      body: { name: "Bad Local", provider: "slack", url: "http://127.0.0.1/hook", events: ["deal_won"] },
      session: owner,
    });
    expect(badLocal.status).toBe(422);

    const badMeta = await api(w("/chat-alerts"), {
      body: { name: "Bad Metadata", provider: "teams", url: "https://169.254.169.254/latest", events: ["deal_won"] },
      session: owner,
    });
    expect(badMeta.status).toBe(422);

    const created = await api(w("/chat-alerts"), {
      body: { name: "#wins", provider: "slack", url: "https://hooks.slack.com/services/T00/B00/XXX", events: ["deal_won", "quote_accepted"] },
      session: owner,
    });
    expect(created.status).toBe(201);

    const patched = await api(w(`/chat-alerts/${created.json.id}`), {
      method: "PATCH",
      body: { enabled: false },
      session: owner,
    });
    expect(patched.status).toBe(200);
    expect(patched.json.enabled).toBe(false);

    const list = await api(w("/chat-alerts"), { session: owner });
    expect(list.json.items.some((a: { id: string }) => a.id === created.json.id)).toBe(true);

    const del = await api(w(`/chat-alerts/${created.json.id}`), { method: "DELETE", session: owner });
    expect(del.status).toBe(204);
  });
});

describe("global tags & bulk tagging", () => {
  it("tags records, filters lists by tag_id, and supports bulk add/remove", async () => {
    const vip = (await api(w("/tags"), { body: { name: "VIP", color: "emerald" }, session: owner })).json;
    const ent = (await api(w("/tags"), { body: { name: "Enterprise", color: "indigo" }, session: owner })).json;

    const p1 = (await api(w("/people"), { body: { first_name: "TagOne", last_name: "User" }, session: owner })).json;
    const p2 = (await api(w("/people"), { body: { first_name: "TagTwo", last_name: "User" }, session: owner })).json;

    const setRes = await api(w(`/people/${p1.id}/tags`), {
      method: "PUT",
      body: { tag_ids: [vip.id] },
      session: owner,
    });
    expect(setRes.status).toBe(200);
    expect(setRes.json.items.map((t: { id: string }) => t.id)).toEqual([vip.id]);

    const filteredVip = await api(w(`/people?tag_id=${vip.id}`), { session: owner });
    expect(filteredVip.status).toBe(200);
    expect(filteredVip.json.items.map((r: { id: string }) => r.id)).toEqual([p1.id]);
    expect(filteredVip.json.items[0].tags.some((t: { name: string }) => t.name === "VIP")).toBe(true);

    // Bulk add Enterprise tag to both people
    const bulkAdd = await api(w("/bulk/people"), {
      body: { action: "tag", ids: [p1.id, p2.id], tag_id: ent.id, mode: "add" },
      session: owner,
    });
    expect(bulkAdd.status).toBe(200);

    const filteredEnt = await api(w(`/people?tag_id=${ent.id}`), { session: owner });
    expect(filteredEnt.json.items.length).toBe(2);

    // Bulk remove Enterprise tag from p1
    const bulkRemove = await api(w("/bulk/people"), {
      body: { action: "tag", ids: [p1.id], tag_id: ent.id, mode: "remove" },
      session: owner,
    });
    expect(bulkRemove.status).toBe(200);

    const filteredEntAfter = await api(w(`/people?tag_id=${ent.id}`), { session: owner });
    expect(filteredEntAfter.json.items.map((r: { id: string }) => r.id)).toEqual([p2.id]);

    const delTag = await api(w(`/tags/${vip.id}`), { method: "DELETE", session: owner });
    expect(delTag.status).toBe(204);
  });
});

describe("workspace onboarding checklist", () => {
  it("reports real setup progress and persists dismissal", async () => {
    const before = await api(w("/onboarding-status"), { session: owner });
    expect(before.status).toBe(200);
    expect(before.json.dismissed).toBe(false);
    expect(before.json.has_contacts).toBe(true);
    expect(before.json.has_deals).toBe(true);
    expect(before.json.has_forms_or_quotes).toBe(true);

    const dismissed = await api(w("/onboarding-status/dismiss"), { method: "POST", session: owner });
    expect(dismissed.status).toBe(200);
    expect(dismissed.json.dismissed).toBe(true);

    const after = await api(w("/onboarding-status"), { session: owner });
    expect(after.json.dismissed).toBe(true);
  });
});
