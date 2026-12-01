import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { prepareTrackedEmail } from "../src/worker/lib/email-tracking";
import { runWorkspaceQuoteNudges } from "../src/worker/lib/quote-nudges";
import { isScheduleDue, runWorkspaceReportSchedules } from "../src/worker/lib/report-scheduler";
import { api, createWorkspace, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let ownerId: string;
let repA: Session;
let repAId: string;
let repB: Session;
let repBId: string;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;

// Minimal valid 1x1 PNG data URL for e-signature tests
const VALID_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

beforeAll(async () => {
  owner = await signIn(uniqueEmail("enh4-owner"));
  ownerId = (await api("/me", { session: owner })).json.user.id;
  wid = await createWorkspace(owner, "Clearline Scale Co");

  const emailA = uniqueEmail("enh4-repa");
  const invA = await api(w("/invites"), { body: { email: emailA, role: "member" }, session: owner });
  repA = await signIn(emailA);
  await api("/invites/accept", { body: { token: new URL(invA.json.dev_link).hash.replace("#token=", "") }, session: repA });
  repAId = (await api("/me", { session: repA })).json.user.id;

  const emailB = uniqueEmail("enh4-repb");
  const invB = await api(w("/invites"), { body: { email: emailB, role: "member" }, session: owner });
  repB = await signIn(emailB);
  await api("/invites/accept", { body: { token: new URL(invB.json.dev_link).hash.replace("#token=", "") }, session: repB });
  repBId = (await api("/me", { session: repB })).json.user.id;
});

describe("1. automated lead routing (round-robin & rules)", () => {
  it("routes by field rule first, then rotates evenly with round-robin across forms, people, and deals", async () => {
    // Non-admins cannot manage routing rules
    const forbidden = await api(w("/lead-routing"), {
      body: { name: "Unauthorized", mode: "direct", apply_to: "all", match_field: "any", match_op: "contains", match_value: "", assignee_ids: [repAId] },
      session: repA,
    });
    expect(forbidden.status).toBe(403);

    // Rule 1 (higher priority): Enterprise domain routes directly to Rep B
    const entRule = await api(w("/lead-routing"), {
      body: {
        name: "Enterprise accounts",
        position: 0,
        mode: "direct",
        apply_to: "all",
        match_field: "email",
        match_op: "contains",
        match_value: "@enterprise.io",
        assignee_ids: [repBId],
      },
      session: owner,
    });
    expect(entRule.status).toBe(201);

    // Rule 2: Fallback round-robin between Rep A and Rep B
    const rrRule = await api(w("/lead-routing"), {
      body: {
        name: "Inbound Round-Robin",
        position: 1,
        mode: "round_robin",
        apply_to: "all",
        match_field: "any",
        match_op: "contains",
        match_value: "",
        assignee_ids: [repAId, repBId],
      },
      session: owner,
    });
    expect(rrRule.status).toBe(201);

    // Create an unowned person matching @enterprise.io -> must route to Rep B
    const pEnt = await api(w("/people"), {
      body: { first_name: "Elena", last_name: "Corp", email: "elena@enterprise.io" },
      session: owner,
    });
    expect(pEnt.status).toBe(201);
    expect(pEnt.json.owner_id).toBe(repBId);

    // Create 3 unowned people -> must rotate Rep A, Rep B, Rep A
    const p1 = await api(w("/people"), { body: { first_name: "Lead", last_name: "One", email: "lead1@example.com" }, session: owner });
    const p2 = await api(w("/people"), { body: { first_name: "Lead", last_name: "Two", email: "lead2@example.com" }, session: owner });
    const p3 = await api(w("/people"), { body: { first_name: "Lead", last_name: "Three", email: "lead3@example.com" }, session: owner });
    expect(p1.json.owner_id).toBe(repAId);
    expect(p2.json.owner_id).toBe(repBId);
    expect(p3.json.owner_id).toBe(repAId);

    // Web-to-lead form with no explicit owner_id uses routing rules too
    const form = await api(w("/forms"), {
      body: {
        name: "Demo Request",
        fields: [
          { key: "name", label: "Your name", type: "text", required: true },
          { key: "email", label: "Work email", type: "email", required: true },
        ],
        create_deal: true,
        enabled: true,
      },
      session: owner,
    });
    expect(form.status).toBe(201);
    const submit = await api(`/public/forms/${wid}/${form.json.token}/submit`, {
      body: { values: { name: "Inbound VIP", email: "vip@enterprise.io" } },
    });
    expect(submit.status).toBe(201);

    const people = await api(w("/people?q=vip@enterprise.io"), { session: owner });
    expect(people.json.items[0]?.owner_id).toBe(repBId);

    // Pause and delete routing rules so later tests have predictable explicit ownership
    const paused = await api(w(`/lead-routing/${rrRule.json.id}`), { method: "PATCH", body: { enabled: false }, session: owner });
    expect(paused.status).toBe(200);
    expect(paused.json.enabled).toBe(false);
    expect((await api(w(`/lead-routing/${entRule.json.id}`), { method: "DELETE", session: owner })).status).toBe(204);
    expect((await api(w(`/lead-routing/${rrRule.json.id}`), { method: "DELETE", session: owner })).status).toBe(204);
  });
});

describe("2. stage checklists & call playbooks", () => {
  it("stores stage guidance + checklist items and persists per-deal completion progress", async () => {
    const pipes = await api(w("/pipelines"), { session: owner });
    const pipe = pipes.json.items[0];
    const openStages = pipe.stages.filter((s: { kind: string }) => s.kind === "open");
    const stage1 = openStages[0];
    const stage2 = openStages[1];

    // Configure playbook on stage 1
    const put = await api(w(`/stages/${stage1.id}/playbook`), {
      method: "PUT",
      body: {
        guidance: "Ask about timeline, current pain, and economic buyer.",
        items: [
          { id: "budget", label: "Budget confirmed", required: true },
          { id: "champ", label: "Champion identified", required: false },
        ],
      },
      session: owner,
    });
    expect(put.status).toBe(200);
    expect(put.json.items).toHaveLength(2);

    const listPb = await api(w("/stage-playbooks"), { session: owner });
    expect(listPb.status).toBe(200);
    expect(listPb.json.items.some((x: { stage_id: string }) => x.stage_id === stage1.id)).toBe(true);

    // Create deal in stage 1
    const deal = await api(w("/deals"), {
      body: { name: "Playbook Deal", pipeline_id: pipe.id, stage_id: stage1.id, amount_minor: 500_000, owner_id: repAId },
      session: owner,
    });
    expect(deal.status).toBe(201);

    const pb0 = await api(w(`/deals/${deal.json.id}/playbook`), { session: repA });
    expect(pb0.status).toBe(200);
    expect(pb0.json.guidance).toContain("economic buyer");
    expect(pb0.json.completed).toBe(0);
    expect(pb0.json.total).toBe(2);

    // Check first item
    const pb1 = await api(w(`/deals/${deal.json.id}/playbook/toggle`), {
      body: { stage_id: stage1.id, item_id: "budget", checked: true },
      session: repA,
    });
    expect(pb1.status).toBe(200);
    expect(pb1.json.completed).toBe(1);
    expect(pb1.json.items.find((i: { id: string }) => i.id === "budget").checked).toBe(true);

    // Uncheck first item
    const pb2 = await api(w(`/deals/${deal.json.id}/playbook/toggle`), {
      body: { stage_id: stage1.id, item_id: "budget", checked: false },
      session: repA,
    });
    expect(pb2.json.completed).toBe(0);

    // Move deal to stage 2 (no playbook yet -> empty items)
    await api(w(`/deals/${deal.json.id}`), { method: "PATCH", body: { stage_id: stage2.id }, session: repA });
    const pbStage2 = await api(w(`/deals/${deal.json.id}/playbook`), { session: repA });
    expect(pbStage2.json.stage_id).toBe(stage2.id);
    expect(pbStage2.json.total).toBe(0);
  });
});

describe("3. team leaderboard & rep performance", () => {
  it("ranks reps by won revenue with win rate, weighted pipeline, activities, tasks, and quota attainment", async () => {
    const pipes = await api(w("/pipelines"), { session: owner });
    const pipe = pipes.json.items[0];
    const openStage = pipe.stages.find((s: { kind: string }) => s.kind === "open");
    const wonStage = pipe.stages.find((s: { kind: string }) => s.kind === "won");
    const lostStage = pipe.stages.find((s: { kind: string }) => s.kind === "lost");

    const now = new Date();
    const period = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;

    // Set individual goal for Rep A: $50,000
    await api(w("/goals"), {
      body: { period, owner_id: repAId, currency: "USD", target_minor: 5_000_000 },
      session: owner,
    });

    // Rep A wins $30,000 and loses 1 deal -> 50% win rate, 60% quota attainment
    const wonA = await api(w("/deals"), {
      body: { name: "Rep A Big Win", pipeline_id: pipe.id, stage_id: wonStage.id, amount_minor: 3_000_000, owner_id: repAId },
      session: owner,
    });
    await api(w("/deals"), {
      body: { name: "Rep A Lost", pipeline_id: pipe.id, stage_id: lostStage.id, amount_minor: 500_000, owner_id: repAId },
      session: owner,
    });
    // Rep B wins $10,000 and has open deal
    await api(w("/deals"), {
      body: { name: "Rep B Win", pipeline_id: pipe.id, stage_id: wonStage.id, amount_minor: 1_000_000, owner_id: repBId },
      session: owner,
    });
    await api(w("/deals"), {
      body: { name: "Rep B Open", pipeline_id: pipe.id, stage_id: openStage.id, amount_minor: 2_000_000, owner_id: repBId },
      session: owner,
    });

    // Rep A logs a note and completes a task
    await api(w("/notes"), { body: { target_type: "deals", target_id: wonA.json.id, body: "Closed cleanly!", type: "call" }, session: repA });
    const t = await api(w("/tasks"), { body: { title: "Send kickoff deck", assignee_id: repAId }, session: repA });
    await api(w(`/tasks/${t.json.id}`), { method: "PATCH", body: { done: true }, session: repA });

    const lb = await api(w(`/leaderboard?days=30&pipeline_id=${pipe.id}`), { session: owner });
    expect(lb.status).toBe(200);
    expect(lb.json.reps.length).toBeGreaterThanOrEqual(3);
    // Rep A should be #1 with $30,000 won
    expect(lb.json.reps[0].user_id).toBe(repAId);
    expect(lb.json.reps[0].won_minor).toBe(3_000_000);
    expect(lb.json.reps[0].win_rate).toBeCloseTo(0.5, 2);
    expect(lb.json.reps[0].attainment_pct).toBe(60);
    expect(lb.json.reps[0].activities_count).toBeGreaterThanOrEqual(1);
    expect(lb.json.reps[0].tasks_completed).toBeGreaterThanOrEqual(1);

    const repBStats = lb.json.reps.find((r: { user_id: string }) => r.user_id === repBId);
    expect(repBStats.won_minor).toBe(1_000_000);
    expect(repBStats.open_count).toBeGreaterThanOrEqual(1);
  });
});

describe("4. quote revisions, e-signature capture & expiry nudges", () => {
  it("creates linked revisions, validates and captures drawn e-signatures with SHA-256 hash, and sends expiry nudges once", async () => {
    const pipes = await api(w("/pipelines"), { session: owner });
    const pipe = pipes.json.items[0];
    const openStage = pipe.stages.find((s: { kind: string }) => s.kind === "open");

    const contact = await api(w("/people"), {
      body: { first_name: "Morgan", last_name: "Buyer", email: "morgan.buyer@acme.test", owner_id: repAId },
      session: owner,
    });
    const deal = await api(w("/deals"), {
      body: { name: "Annual Contract", pipeline_id: pipe.id, stage_id: openStage.id, person_id: contact.json.id, amount_minor: 1_200_000, owner_id: repAId },
      session: owner,
    });

    const tomorrow = new Date(Date.now() + 24 * 3600_000).toISOString().slice(0, 10);
    const q1 = await api(w("/quotes"), {
      body: {
        deal_id: deal.json.id,
        title: "Annual Plan",
        valid_until: tomorrow,
        lines: [{ name: "Platform License", quantity_milli: 1000, unit_price_minor: 1_200_000, discount_bp: 0 }],
      },
      session: owner,
    });
    expect(q1.status).toBe(201);

    // Mark v1 as sent so expiry nudge runner picks it up
    await api(w(`/quotes/${q1.json.id}/status`), { body: { status: "sent" }, session: owner });

    // Run expiry nudges: should send 1 nudge, notify owner, and mark expiry_nudged_at
    const nudged1 = await runWorkspaceQuoteNudges(env, wid, Date.now());
    expect(nudged1).toBe(1);
    const nudged2 = await runWorkspaceQuoteNudges(env, wid, Date.now());
    expect(nudged2).toBe(0); // Not double-nudged

    const q1After = await api(w(`/quotes/${q1.json.id}`), { session: owner });
    expect(q1After.json.expiry_nudged_at).toBeTruthy();

    // Create revision v2 from v1
    const q2 = await api(w(`/quotes/${q1.json.id}/revise`), { method: "POST", session: owner });
    expect(q2.status).toBe(201);
    expect(q2.json.revision_number).toBe(2);
    expect(q2.json.revision_group_id).toBe(q1.json.id);

    const revs = await api(w(`/quotes/${q2.json.id}/revisions`), { session: owner });
    expect(revs.status).toBe(200);
    expect(revs.json.items.map((r: { revision_number: number }) => r.revision_number)).toEqual([2, 1]);

    // Enable share link on v2 and test e-signature capture
    const share = await api(w(`/quotes/${q2.json.id}/share`), { method: "POST", session: owner });
    expect(share.status).toBe(200);

    // Drawn signature with invalid (non-PNG) data must be rejected with 422
    const badSig = await api(`/public/quotes/${wid}/${share.json.token}/accept`, {
      body: { name: "Morgan Buyer", signature_type: "drawn", signature_data: "javascript:alert(1)" },
    });
    expect(badSig.status).toBe(422);

    // Valid drawn PNG signature succeeds and returns signature_hash
    const accepted = await api(`/public/quotes/${wid}/${share.json.token}/accept`, {
      body: {
        name: "Morgan Buyer",
        email: "morgan.buyer@acme.test",
        note: "PO-9921",
        signature_type: "drawn",
        signature_data: VALID_PNG_DATA_URL,
      },
    });
    expect(accepted.status).toBe(200);
    expect(accepted.json.quote.status).toBe("accepted");
    expect(accepted.json.quote.signature_type).toBe("drawn");
    expect(accepted.json.quote.signature_data).toBe(VALID_PNG_DATA_URL);
    expect(typeof accepted.json.quote.signature_hash).toBe("string");
    expect(accepted.json.quote.signature_hash.length).toBe(64);
  });
});

describe("5. scheduled report emails", () => {
  it("evaluates due windows accurately and delivers scheduled report digests", async () => {
    // Unit checks for isScheduleDue
    const mon08 = Date.UTC(2026, 5, 1, 8, 15, 0); // Monday June 1, 2026 08:15 UTC (also 1st of month)
    expect(isScheduleDue({ enabled: true, cadence: "daily", day_of_week: 1, hour_utc: 8, last_sent_at: null }, mon08)).toBe(true);
    expect(isScheduleDue({ enabled: true, cadence: "weekly", day_of_week: 1, hour_utc: 8, last_sent_at: null }, mon08)).toBe(true);
    expect(isScheduleDue({ enabled: true, cadence: "weekly", day_of_week: 2, hour_utc: 8, last_sent_at: null }, mon08)).toBe(false);
    expect(isScheduleDue({ enabled: true, cadence: "monthly", day_of_week: 1, hour_utc: 8, last_sent_at: null }, mon08)).toBe(true);
    expect(isScheduleDue({ enabled: false, cadence: "daily", day_of_week: 1, hour_utc: 8, last_sent_at: null }, mon08)).toBe(false);
    // Dedup within 20h
    expect(isScheduleDue({ enabled: true, cadence: "daily", day_of_week: 1, hour_utc: 8, last_sent_at: mon08 - 3600_000 }, mon08)).toBe(false);

    // Save a report, then schedule it
    const saved = await api(w("/reports"), {
      body: {
        name: "Pipeline by Stage",
        spec: {
          object: "deals",
          group_by: { field: "stage" },
          filters: [],
        },
      },
      session: owner,
    });
    expect(saved.status).toBe(201);

    const sched = await api(w("/report-schedules"), {
      body: {
        report_id: saved.json.id,
        name: "Monday Executive Brief",
        recipients: ["exec@acme.test", "ops@acme.test"],
        cadence: "weekly",
        day_of_week: 1,
        hour_utc: 8,
        enabled: true,
      },
      session: owner,
    });
    expect(sched.status).toBe(201);

    // Non-matching hour sends 0
    const offHour = Date.UTC(2026, 5, 1, 14, 0, 0);
    expect(await runWorkspaceReportSchedules(env, wid, offHour)).toBe(0);

    // Matching hour sends to both recipients
    const sent = await runWorkspaceReportSchedules(env, wid, mon08);
    expect(sent).toBe(2);

    // Manual send-now works immediately too
    const manual = await api(w(`/report-schedules/${sched.json.id}/send-now`), { method: "POST", session: owner });
    expect(manual.status).toBe(200);
    expect(manual.json.sent).toBe(2);

    // Delete schedule
    expect((await api(w(`/report-schedules/${sched.json.id}`), { method: "DELETE", session: owner })).status).toBe(204);
  });
});

describe("6. optional email open & link tracking", () => {
  it("is off by default, rewrites only safe public links when enabled, tracks opens/clicks, and notifies sender", async () => {
    // Unit check: localhost links are never wrapped for click tracking
    const prep = prepareTrackedEmail("https://app.clearline.test", wid, "Check https://example.com/pricing and http://127.0.0.1/secret", {
      trackOpens: true,
      trackClicks: true,
    });
    expect(prep.links).toHaveLength(1);
    expect(prep.links[0].targetUrl).toBe("https://example.com/pricing");
    expect(prep.html).toContain(`/api/public/t/o/${wid}/${prep.openToken}`);
    expect(prep.html).toContain(`/api/public/t/c/${wid}/${prep.links[0].token}`);

    // Default workspace settings have tracking off
    const defaults = await api(w("/email-settings"), { session: owner });
    expect(defaults.status).toBe(200);
    expect(defaults.json.track_opens).toBe(false);
    expect(defaults.json.track_clicks).toBe(false);

    // Enable open & click tracking
    const enabled = await api(w("/email-settings"), {
      method: "PUT",
      body: { capture_replies: false, track_opens: true, track_clicks: true },
      session: owner,
    });
    expect(enabled.status).toBe(200);
    expect(enabled.json.track_opens).toBe(true);
    expect(enabled.json.track_clicks).toBe(true);

    // Create a contact and send a tracked email
    const person = await api(w("/people"), {
      body: { first_name: "Track", last_name: "Prospect", email: "track.prospect@example.com", owner_id: ownerId },
      session: owner,
    });
    const send = await api(w("/emails"), {
      body: {
        person_id: person.json.id,
        subject: "Proposal link inside",
        body: "Hi Track, review our deck at https://example.com/deck today!",
      },
      session: owner,
    });
    expect(send.status).toBe(201);
    expect(send.json.tracking_token).toBeTruthy();
    expect(send.json.tracking_links).toHaveLength(1);

    // Trigger open pixel twice -> returns valid 1x1 GIF both times
    const openRes1 = await exports.default.fetch(`https://crm.test/api/public/t/o/${wid}/${send.json.tracking_token}`);
    expect(openRes1.status).toBe(200);
    expect(openRes1.headers.get("content-type")).toBe("image/gif");
    const gifBytes = new Uint8Array(await openRes1.arrayBuffer());
    expect(gifBytes.length).toBe(43);
    expect(String.fromCharCode(...gifBytes.slice(0, 6))).toBe("GIF89a");

    await exports.default.fetch(`https://crm.test/api/public/t/o/${wid}/${send.json.tracking_token}`);

    // Trigger click redirect -> 302 to https://example.com/deck
    const clickRes = await exports.default.fetch(`https://crm.test/api/public/t/c/${wid}/${send.json.tracking_links[0].token}`, {
      redirect: "manual",
    });
    expect(clickRes.status).toBe(302);
    expect(clickRes.headers.get("location")).toBe("https://example.com/deck");

    // Timeline reflects 2 opens and 1 click
    const timeline = await api(w(`/people/${person.json.id}/timeline`), { session: owner });
    const emailAct = timeline.json.items.find((a: { id: string }) => a.id === send.json.id);
    expect(emailAct.tracking.opens).toBe(2);
    expect(emailAct.tracking.clicks).toBe(1);

    // Notifications contain 1 email_opened and 1 email_clicked (first-event only)
    const notifs = await api(w("/notifications"), { session: owner });
    const openNotifs = notifs.json.items.filter((n: { type: string; title: string }) => n.type === "email_opened" && n.title.includes("Proposal link inside"));
    const clickNotifs = notifs.json.items.filter((n: { type: string; title: string }) => n.type === "email_clicked" && n.title.includes("Proposal link inside"));
    expect(openNotifs).toHaveLength(1);
    expect(clickNotifs).toHaveLength(1);
  });
});

describe("7. owner-only visibility & rep offboarding reassign", () => {
  it("scopes rep views/search/access to own records in owner_only mode and transfers everything on offboarding", async () => {
    // Create records owned by Rep A and Rep B
    const pA = await api(w("/people"), {
      body: { first_name: "AlphaOnly", last_name: "Client", email: "alpha.only@example.com", owner_id: repAId },
      session: owner,
    });
    const pB = await api(w("/people"), {
      body: { first_name: "BetaOnly", last_name: "Client", email: "beta.only@example.com", owner_id: repBId },
      session: owner,
    });
    const taskA = await api(w("/tasks"), {
      body: { title: "Rep A Open Task", assignee_id: repAId },
      session: owner,
    });
    expect(pA.status).toBe(201);
    expect(pB.status).toBe(201);
    expect(taskA.status).toBe(201);

    // Enable owner_only visibility
    const vis = await api(w("/visibility-settings"), { method: "PUT", body: { visibility_mode: "owner_only" }, session: owner });
    expect(vis.status).toBe(200);
    expect(vis.json.visibility_mode).toBe("owner_only");

    // Rep A sees AlphaOnly in list & search, never BetaOnly
    const listA = await api(w("/people?limit=100"), { session: repA });
    expect(listA.json.items.some((x: { id: string }) => x.id === pA.json.id)).toBe(true);
    expect(listA.json.items.some((x: { id: string }) => x.id === pB.json.id)).toBe(false);

    const searchA = await api(w("/search?q=BetaOnly"), { session: repA });
    expect(searchA.json.items.some((x: { object_id: string }) => x.object_id === pB.json.id)).toBe(false);

    // Direct GET / PATCH / DELETE on Rep B's contact by Rep A is forbidden (403)
    expect((await api(w(`/people/${pB.json.id}`), { session: repA })).status).toBe(403);
    expect((await api(w(`/people/${pB.json.id}`), { method: "PATCH", body: { title: "Hack" }, session: repA })).status).toBe(403);
    expect((await api(w(`/people/${pB.json.id}`), { method: "DELETE", session: repA })).status).toBe(403);

    // Owner/admin still sees everything
    expect((await api(w(`/people/${pB.json.id}`), { session: owner })).status).toBe(200);

    // Offboard Rep A -> transfer all records & open tasks to Rep B and remove Rep A
    const ownerRemoveAttempt = await api(w(`/members/${ownerId}/reassign`), {
      body: { to_user_id: repBId, remove_member: true },
      session: owner,
    });
    expect(ownerRemoveAttempt.status).toBe(403);

    const offboard = await api(w(`/members/${repAId}/reassign`), {
      body: { to_user_id: repBId, remove_member: true },
      session: owner,
    });
    expect(offboard.status).toBe(200);
    expect(offboard.json.removed).toBe(true);
    expect(offboard.json.reassigned.people).toBeGreaterThanOrEqual(1);
    expect(offboard.json.reassigned.tasks).toBeGreaterThanOrEqual(1);

    // Rep B now owns AlphaOnly and Rep A's open task, and can view AlphaOnly even in owner_only mode!
    const pAAfter = await api(w(`/people/${pA.json.id}`), { session: repB });
    expect(pAAfter.status).toBe(200);
    expect(pAAfter.json.owner_id).toBe(repBId);

    const taskAfter = await api(w(`/tasks/${taskA.json.id}`), { session: repB });
    expect(taskAfter.status).toBe(200);
    expect(taskAfter.json.assignee_id).toBe(repBId);

    // Removed Rep A immediately loses workspace access
    const kicked = await api(w("/people"), { session: repA });
    expect([403, 404]).toContain(kicked.status);

    // Restore workspace-wide mode
    const restored = await api(w("/visibility-settings"), { method: "PUT", body: { visibility_mode: "workspace" }, session: owner });
    expect(restored.json.visibility_mode).toBe("workspace");
  });
});
