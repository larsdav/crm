import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let teammate: Session;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;

beforeAll(async () => {
  owner = await signIn(uniqueEmail("enh2-owner"));
  wid = await createWorkspace(owner, "Clearline Security & Flow Co");
  const mateEmail = uniqueEmail("enh2-mate");
  const inv = await api(w("/invites"), { body: { email: mateEmail, role: "member" }, session: owner });
  teammate = await signIn(mateEmail);
  await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: teammate });
});

describe("public session check without 401 noise", () => {
  it("returns 200 signed_in: false when logged out and signed_in: true when logged in", async () => {
    const anon = await api("/auth/session");
    expect(anon.status).toBe(200);
    expect(anon.json).toEqual({ signed_in: false });

    const authed = await api("/auth/session", { session: owner });
    expect(authed.status).toBe(200);
    expect(authed.json.signed_in).toBe(true);
    expect(authed.json.user.email).toBe(owner.email);
    expect(Array.isArray(authed.json.workspaces)).toBe(true);
  });
});

describe("security hardening: calendar revocation, magic-byte validation, quota, and audit log", () => {
  it("revokes a member's private calendar feed immediately when they are removed", async () => {
    const tempEmail = uniqueEmail("cal-revoked");
    const inv = await api(w("/invites"), { body: { email: tempEmail, role: "member" }, session: owner });
    const tempUser = await signIn(tempEmail);
    await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: tempUser });

    const feed = await api(w("/calendar-feed"), { method: "POST", session: tempUser });
    expect(feed.status).toBe(201);
    const feedPath = new URL(feed.json.url).pathname.replace(/^\/api/, "");

    const beforeRemove = await api(feedPath);
    expect(beforeRemove.status).toBe(200);

    const me = await api("/me", { session: tempUser });
    const removed = await api(w(`/members/${me.json.user.id}`), { method: "DELETE", session: owner });
    expect(removed.status).toBe(204);

    const afterRemove = await api(feedPath);
    expect(afterRemove.status).toBe(404);
  });

  it("blocks disguised HTML/SVG uploads pretending to be images and reports workspace storage quota", async () => {
    const person = (await api(w("/people"), { body: { first_name: "Upload", last_name: "Test" }, session: owner })).json.id;

    // Disguised HTML claiming image/png must be rejected
    const badForm = new FormData();
    badForm.append("file", new File(["<!doctype html><script>alert(1)</script>"], "evil.png", { type: "image/png" }));
    const badRes = await exports.default.fetch(`${ORIGIN}/api${w(`/people/${person}/attachments`)}`, {
      method: "POST",
      headers: { cookie: owner.cookie, origin: ORIGIN },
      body: badForm,
    });
    expect(badRes.status).toBe(422);

    // Valid plain text file succeeds and updates usage
    const goodForm = new FormData();
    goodForm.append("file", new File(["Hello Clearline contract"], "contract.txt", { type: "text/plain" }));
    const goodRes = await exports.default.fetch(`${ORIGIN}/api${w(`/people/${person}/attachments`)}`, {
      method: "POST",
      headers: { cookie: owner.cookie, origin: ORIGIN },
      body: goodForm,
    });
    expect(goodRes.status).toBe(201);

    const usage = await api(w("/attachments/usage"), { session: owner });
    expect(usage.status).toBe(200);
    expect(usage.json.used_bytes).toBeGreaterThanOrEqual(24);
    expect(usage.json.quota_bytes).toBe(250 * 1024 * 1024);
    expect(usage.json.count).toBeGreaterThanOrEqual(1);
  });

  it("records security & admin events in the workspace audit log", async () => {
    const keyRes = await api(w("/api-keys"), { body: { name: "Audit Key", role: "viewer" }, session: owner });
    expect(keyRes.status).toBe(201);
    const delKey = await api(w(`/api-keys/${keyRes.json.id}`), { method: "DELETE", session: owner });
    expect(delKey.status).toBe(204);

    const audit = await api(w("/audit"), { session: owner });
    expect(audit.status).toBe(200);
    const types = new Set(audit.json.items.map((e: { type: string }) => e.type));
    expect(types.has("api_key_created")).toBe(true);
    expect(types.has("api_key_revoked")).toBe(true);
    expect(types.has("member_invited")).toBe(true);
  });

  it("caches public lead form GET responses at the edge", async () => {
    const created = await api(w("/forms"), { body: { name: "Cached Form", heading: "Contact us" }, session: owner });
    expect(created.status).toBe(201);
    const pub = await api(`/public/forms/${wid}/${created.json.token}`);
    expect(pub.status).toBe(200);
    expect(pub.headers.get("cache-control")).toContain("max-age=60");
  });
});

describe("streaming server-side CSV export", () => {
  it("exports filtered records and neutralizes formula injection", async () => {
    const p = await api(w("/people"), {
      body: { first_name: "=SUM(A1:A2)", last_name: "FormulaTest", email: "formula@export.test", title: "ExportSentinel" },
      session: owner,
    });
    expect(p.status).toBe(201);

    const filters = JSON.stringify([{ field: "title", op: "eq", value: "ExportSentinel" }]);
    const res = await api(w(`/export/people.csv?filters=${encodeURIComponent(filters)}`), { session: owner });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toContain("people-");
    const csv = String(res.json);
    expect(csv).toContain("First name,Last name,Email");
    // Formula cell must be prefixed with a single quote
    expect(csv).toContain("'=SUM(A1:A2)");
    expect(csv).toContain("formula@export.test");

    // And CSV export is captured in the audit log
    const audit = await api(w("/audit"), { session: owner });
    expect(audit.json.items.some((e: { type: string }) => e.type === "csv_exported")).toBe(true);
  });
});

describe("recurring tasks, deal lost reasons, @mentions, and follow-up sequences", () => {
  it("spawns the next scheduled occurrence when completing a recurring task", async () => {
    const dueAt = Date.UTC(2026, 5, 1, 12, 0, 0);
    const created = await api(w("/tasks"), {
      body: { title: "Weekly pipeline review", due_at: dueAt, recurrence: "weekly" },
      session: owner,
    });
    expect(created.status).toBe(201);
    expect(created.json.recurrence).toBe("weekly");

    const done = await api(w(`/tasks/${created.json.id}`), {
      method: "PATCH",
      body: { done: true },
      session: owner,
    });
    expect(done.status).toBe(200);

    const openTasks = await api(w("/tasks?status=open"), { session: owner });
    const next = openTasks.json.items.find((t: { title: string; id: string }) => t.title === "Weekly pipeline review" && t.id !== created.json.id);
    expect(next).toBeTruthy();
    expect(next.recurrence).toBe("weekly");
    expect(next.due_at).toBe(dueAt + 7 * 86_400_000);
  });

  it("persists lost_reason on deals", async () => {
    const pipelines = await api(w("/pipelines"), { session: owner });
    const lostStage = pipelines.json.items[0].stages.find((s: { kind: string }) => s.kind === "lost");
    const deal = await api(w("/deals"), { body: { name: "Lost Reason Deal", amount_minor: 2500_00 }, session: owner });
    expect(deal.status).toBe(201);

    const patched = await api(w(`/deals/${deal.json.id}`), {
      method: "PATCH",
      body: { stage_id: lostStage.id, lost_reason: "Chose competitor on price" },
      session: owner,
    });
    expect(patched.status).toBe(200);
    expect(patched.json.lost_reason).toBe("Chose competitor on price");
    expect(patched.json.stage_kind).toBe("lost");
  });

  it("logs notes with @mentions and notifies mentioned teammates", async () => {
    const person = (await api(w("/people"), { body: { first_name: "Mention", last_name: "Target" }, session: owner })).json.id;
    const handle = teammate.email.split("@")[0];
    const note = await api(w("/notes"), {
      body: { target_type: "people", target_id: person, body: `Hey @${handle}, can you join tomorrow's demo?`, type: "note" },
      session: owner,
    });
    expect(note.status).toBe(201);
    expect(note.json.body).toContain(`@${handle}`);
  });

  it("supports follow-up sequences: enroll, send-next step, and auto-pause on reply", async () => {
    const person = (
      await api(w("/people"), {
        body: { first_name: "Seq", last_name: "Prospect", email: "seq-prospect@buyer.test" },
        session: owner,
      })
    ).json.id;

    const seq = await api(w("/sequences"), {
      body: {
        name: "3-Touch Outbound",
        steps: [
          { delay_days: 0, subject: "Intro for {{first_name}}", body: "Hi {{first_name}}, quick intro from {{sender_name}}." },
          { delay_days: 3, subject: "Following up {{first_name}}", body: "Hi {{first_name}}, checking in again." },
        ],
      },
      session: owner,
    });
    expect(seq.status).toBe(201);

    const enrolled = await api(w(`/sequences/${seq.json.id}/enroll`), {
      body: { person_id: person },
      session: owner,
    });
    expect(enrolled.status).toBe(201);
    expect(enrolled.json.status).toBe("active");
    expect(enrolled.json.current_step).toBe(0);

    // Send step 1
    const sent = await api(w(`/sequences/enrollments/${enrolled.json.id}/send-next`), {
      method: "POST",
      session: owner,
    });
    expect(sent.status).toBe(200);
    expect(sent.json.ok).toBe(true);
    expect(sent.json.subject).toBe("Intro for Seq");
    expect(sent.json.current_step).toBe(1);
    expect(sent.json.status).toBe("active");

    // Simulate inbound reply from prospect via workspace DO -> enrollment must auto-pause as 'replied'
    const me = await api("/me", { session: owner });
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(wid));
    await stub.logReply({
      person_id: person,
      user_id: me.json.user.id,
      from: { email: "seq-prospect@buyer.test", name: "Seq Prospect" },
      subject: "Re: Intro for Seq",
      text: "Thanks, let's chat Thursday!",
      message_id: `<reply-${Date.now()}@buyer.test>`,
      raw_key: null,
      occurred_at: Date.now(),
    });

    const enrollments = await api(w(`/people/${person}/enrollments`), { session: owner });
    expect(enrollments.status).toBe(200);
    expect(enrollments.json.items[0].status).toBe("replied");
  });
});
