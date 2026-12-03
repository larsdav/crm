/**
 * Pre-launch audit, batch B: who can see and change what. Owner-only visibility in imports, write
 * responses, suggestions, quotes, Today, the calendar feed and the leaderboard; member permissions
 * on bulk delete, merge and imports; API keys of demoted admins; sequence enrollments; restored
 * workspaces never sharing files or search vectors with the original.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { runWorkspaceSequences } from "../src/worker/lib/sequence-runner";
import { ownsKey, runPurge } from "../src/worker/queue";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let member: Session;
let ownerId: string;
let memberId: string;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;
const stub = () => env.WORKSPACE.getByName(wid);
const memberView = () => ({ userId: memberId, isAdmin: false });

async function join(session: Session, role: "admin" | "member" | "viewer") {
  const inv = await api(w("/invites"), { body: { email: session.email, role }, session: owner });
  await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session });
  return (await api("/me", { session })).json.user.id as string;
}

async function setPerms(patch: Record<string, boolean>) {
  expect((await api(w("/member-permissions"), { method: "PUT", body: patch, session: owner })).status).toBe(200);
}

const bearer = (key: string, path: string) => exports.default.fetch(`${ORIGIN}/api${path}`, { headers: { authorization: `Bearer ${key}` } });

beforeAll(async () => {
  owner = await signIn(uniqueEmail("vis-owner"));
  wid = await createWorkspace(owner, "Visibility Co");
  ownerId = (await api("/me", { session: owner })).json.user.id;
  member = await signIn(uniqueEmail("vis-member"));
  memberId = await join(member, "member");
  expect((await api(w("/visibility-settings"), { method: "PUT", body: { visibility_mode: "owner_only" }, session: owner })).status).toBe(200);
});

describe("CSV import (issue 3)", () => {
  it("never overwrites, or reveals more than 'already here' about, a record the member can't see", async () => {
    const theirs = (await api(w("/people"), { body: { first_name: "Olive", email: "olive@vis.example", owner_id: ownerId }, session: owner })).json;
    const res = await api(w("/import/people?on_match=overwrite"), {
      body: { rows: [{ first_name: "Hijacked", email: "OLIVE@vis.example", phone: "555" }] },
      session: member,
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ created: 0, updated: 0, skipped: [{ index: 0, reason: "Already in the CRM" }] });
    const after = (await api(w(`/people/${theirs.id}`), { session: owner })).json;
    expect(after).toMatchObject({ first_name: "Olive", phone: null, owner_id: ownerId });
  });

  it("still merges into the member's own records", async () => {
    const mine = (await api(w("/people"), { body: { first_name: "Mia", email: "mia@vis.example", owner_id: memberId }, session: member })).json;
    const res = await api(w("/import/people?on_match=fill"), { body: { rows: [{ first_name: "Mia", email: "mia@vis.example", phone: "123" }] }, session: member });
    expect(res.json).toMatchObject({ created: 0, updated: 1 });
    expect((await api(w(`/people/${mine.id}`), { session: member })).json.phone).toBe("123");
  });

  it("only lets a member give imported rows to themselves", async () => {
    const res = await api(w("/import/people"), {
      body: { rows: [{ first_name: "Gift", email: "gift@vis.example", owner_id: ownerId }, { first_name: "Self", email: "self@vis.example", owner_id: memberId }] },
      session: member,
    });
    expect(res.json.created).toBe(2);
    const list = (await api(w("/people?q=vis.example&limit=100"), { session: owner })).json.items as { email: string; owner_id: string | null }[];
    expect(list.find((p) => p.email === "gift@vis.example")?.owner_id).toBeNull();
    expect(list.find((p) => p.email === "self@vis.example")?.owner_id).toBe(memberId);
  });

  it("counts updating existing records as a bulk edit", async () => {
    await setPerms({ bulk_edit: false });
    try {
      const fill = await api(w("/import/people?on_match=fill"), { body: { rows: [{ first_name: "Nope", email: "nope@vis.example" }] }, session: member });
      expect(fill.status).toBe(403);
      const skip = await api(w("/import/people?on_match=skip"), { body: { rows: [{ first_name: "Fine", email: "fine@vis.example" }] }, session: member });
      expect(skip.status).toBe(200);
      const crm = await api(w("/import/crm/companies"), { body: { source: "hubspot", rows: [{ name: "Blocked Co" }] }, session: member });
      expect(crm.status).toBe(403);
    } finally {
      await setPerms({ bulk_edit: true });
    }
  });

  it("other-CRM imports skip records the member can't see, and don't attach notes to them", async () => {
    const co = (await api(w("/companies"), { body: { name: "Secret Holdings", owner_id: ownerId }, session: owner })).json;
    const res = await api(w("/import/crm/companies"), { body: { source: "hubspot", rows: [{ ext_id: "h1", name: "Secret Holdings", industry: "Spying" }] }, session: member });
    expect(res.json).toMatchObject({ created: 0, updated: 0 });
    expect(res.json.skipped[0].reason).toMatch(/someone else/);
    expect((await api(w(`/companies/${co.id}`), { session: owner })).json.industry).toBeNull();

    // An admin's import maps h2 to the owner's company; the member's note for h2 finds no record it may use.
    await api(w("/import/crm/companies"), { body: { source: "hubspot", rows: [{ ext_id: "h2", name: "Secret Holdings" }] }, session: owner });
    const note = await api(w("/import/crm/notes"), {
      body: { source: "hubspot", rows: [{ ext_id: "n1", target_type: "companies", target_ext_id: "h2", body: "Planted note" }] },
      session: member,
    });
    expect(note.json.created).toBe(0);
    const tl = (await api(w(`/companies/${co.id}/timeline`), { session: owner })).json.items as { body: string }[];
    expect(tl.some((a) => a.body === "Planted note")).toBe(false);
  });
});

describe("write responses (issue 4)", () => {
  it("PATCH and POST responses list only related records the member may see", async () => {
    const co = (await api(w("/companies"), { body: { name: "Shared Parent", owner_id: memberId }, session: member })).json;
    await api(w("/people"), { body: { first_name: "Hidden", last_name: "Contact", company_id: co.id, owner_id: ownerId }, session: owner });
    await api(w("/people"), { body: { first_name: "Visible", company_id: co.id, owner_id: memberId }, session: member });
    const patched = await api(w(`/companies/${co.id}`), { method: "PATCH", body: { industry: "Retail" }, session: member });
    expect(patched.status).toBe(200);
    expect(patched.json.related.people.map((p: { first_name: string }) => p.first_name)).toEqual(["Visible"]);
    // The owner still sees both.
    expect((await api(w(`/companies/${co.id}`), { session: owner })).json.related.people).toHaveLength(2);
  });

  it("handing a record to someone else returns it without related lists, instead of an error", async () => {
    const co = (await api(w("/companies"), { body: { name: "Hand Off", owner_id: memberId }, session: member })).json;
    await api(w("/people"), { body: { first_name: "Child", company_id: co.id, owner_id: memberId }, session: member });
    const res = await api(w(`/companies/${co.id}`), { method: "PATCH", body: { owner_id: ownerId }, session: member });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ id: co.id, owner_id: ownerId, related: {} });
    expect((await api(w(`/companies/${co.id}`), { session: member })).status).toBe(403);
  });
});

describe("member permissions on deleting (issue 10)", () => {
  it("bulk delete and merge need the delete permission, even with bulk edit on", async () => {
    const a = (await api(w("/people"), { body: { first_name: "Dup", last_name: "One", owner_id: memberId }, session: member })).json;
    const b = (await api(w("/people"), { body: { first_name: "Dup", last_name: "One", owner_id: memberId }, session: member })).json;
    await setPerms({ delete: false });
    try {
      const bulk = await api(w("/bulk/people"), { body: { action: "delete", ids: [a.id] }, session: member });
      expect(bulk.status).toBe(403);
      expect(bulk.json.detail).toMatch(/turned off/);
      const merge = await api(w(`/people/${a.id}/merge`), { body: { duplicate_id: b.id }, session: member });
      expect(merge.status).toBe(403);
      // Bulk tagging is still fine.
      const tag = (await api(w("/tags"), { body: { name: "Kept", color: "indigo" }, session: owner })).json;
      expect((await api(w("/bulk/people"), { body: { action: "tag", ids: [a.id], tag_id: tag.id, mode: "add" }, session: member })).status).toBe(200);
    } finally {
      await setPerms({ delete: true });
    }
    expect((await api(w(`/people/${a.id}/merge`), { body: { duplicate_id: b.id }, session: member })).status).toBe(200);
  });
});

describe("API keys (issue 13)", () => {
  it("stop working as soon as their maker isn't an admin, however the role changed", async () => {
    const admin = await signIn(uniqueEmail("vis-admin"));
    const adminId = await join(admin, "admin");
    const k1 = (await api(w("/api-keys"), { body: { name: "One", role: "member" }, session: admin })).json.key as string;
    const k2 = (await api(w("/api-keys"), { body: { name: "Two", role: "viewer" }, session: admin })).json.key as string;
    expect((await bearer(k1, w("/pipelines"))).status).toBe(200);

    // Changed behind the API's back (e.g. a support fix in the database): the key check itself refuses.
    await env.DB.prepare(`UPDATE memberships SET role = 'member' WHERE workspace_id = ? AND user_id = ?`).bind(wid, adminId).run();
    expect((await bearer(k1, w("/pipelines"))).status).toBe(401);
    await env.DB.prepare(`UPDATE memberships SET role = 'admin' WHERE workspace_id = ? AND user_id = ?`).bind(wid, adminId).run();
    expect((await bearer(k1, w("/pipelines"))).status).toBe(200);

    // Through the API: every key is revoked for good, not just hidden.
    expect((await api(w(`/members/${adminId}`), { method: "PATCH", body: { role: "member" }, session: owner })).status).toBe(200);
    await api(w(`/members/${adminId}`), { method: "PATCH", body: { role: "admin" }, session: owner });
    expect((await bearer(k1, w("/pipelines"))).status).toBe(401);
    expect((await bearer(k2, w("/pipelines"))).status).toBe(401);
  });
});

describe("restored workspaces keep their own files and vectors (issue 14)", () => {
  it("restored rows point at copies under the new workspace; rows pointing anywhere else are dropped", async () => {
    const target = await createWorkspace(owner, "Restored Copy");
    const other = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const base = { object_type: "people", object_id: "p1", filename: "a.pdf", content_type: "application/pdf", size_bytes: 3, uploaded_by: ownerId, created_at: 1 };
    const res = await env.WORKSPACE.getByName(target).restoreRows(
      "attachments",
      [
        { ...base, id: "att-ok", r2_key: `attachments/${wid}/att-ok` },
        { ...base, id: "att-foreign", r2_key: `attachments/${other}/x` },
        { ...base, id: "att-escape", r2_key: `attachments/${wid}/../${other}/x` },
      ],
      wid,
    );
    expect(res).toEqual({ rows: 1, copies: [[`attachments/${wid}/att-ok`, `attachments/${target}/att-ok`]] });
    const acts = await env.WORKSPACE.getByName(target).restoreRows(
      "activities",
      [{ id: "act-1", type: "email", body: "x", occurred_at: 1, created_at: 1, metadata: { raw_key: `emails/${wid}/m.eml`, from: "a@b.c" } }],
      wid,
    );
    expect(acts.copies).toEqual([[`emails/${wid}/m.eml`, `emails/${target}/m.eml`]]);
    await runInDurableObject(env.WORKSPACE.getByName(target), (_i, state) => {
      const rows = state.storage.sql.exec(`SELECT id, r2_key FROM attachments`).toArray();
      expect(rows).toEqual([{ id: "att-ok", r2_key: `attachments/${target}/att-ok` }]);
      const meta = JSON.parse(state.storage.sql.exec(`SELECT metadata FROM activities WHERE id = 'act-1'`).one().metadata as string);
      expect(meta).toEqual({ raw_key: `emails/${target}/m.eml`, from: "a@b.c" });
    });
  });

  it("clean-up only deletes the workspace's own files", async () => {
    const other = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    await env.FILES.put(`attachments/${other}/keep`, "theirs");
    await env.FILES.put(`attachments/${wid}/gone`, "ours");
    await runPurge(env, { kind: "purge", workspace_id: wid, r2_keys: [`attachments/${other}/keep`, `attachments/${wid}/gone`], vector_ids: [] });
    expect(await env.FILES.get(`attachments/${other}/keep`)).not.toBeNull();
    expect(await env.FILES.get(`attachments/${wid}/gone`)).toBeNull();
    expect(ownsKey(wid, `quotes/${wid}/q/v1.pdf`)).toBe(true);
    expect(ownsKey(wid, `exports/${wid}/x`)).toBe(false);
    expect(ownsKey(wid, `emails/${other}/x.eml`)).toBe(false);
  });

  it("an attachment row pointing at another workspace's file can't be downloaded or deleted through", async () => {
    const other = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const mine = (await api(w("/people"), { body: { first_name: "Att", owner_id: ownerId }, session: owner })).json;
    await env.FILES.put(`attachments/${other}/secret`, "theirs");
    await runInDurableObject(stub(), (_i, state) => {
      state.storage.sql.exec(
        `INSERT INTO attachments (id, object_type, object_id, filename, content_type, size_bytes, r2_key, uploaded_by, created_at) VALUES ('01J0000000000000000000ATT1', 'people', ?, 's.txt', 'text/plain', 6, ?, ?, 1)`,
        mine.id,
        `attachments/${other}/secret`,
        ownerId,
      );
    });
    expect((await api(w("/attachments/01J0000000000000000000ATT1"), { session: owner })).status).toBe(404);
    expect((await api(w("/attachments/01J0000000000000000000ATT1"), { method: "DELETE", session: owner })).status).toBe(204);
    expect(await env.FILES.get(`attachments/${other}/secret`)).not.toBeNull();
  });
});

describe("AI summary cache (issue 15)", () => {
  it("is kept separately for a member who sees fewer related records", async () => {
    const co = (await api(w("/companies"), { body: { name: "Summary Co", owner_id: memberId }, session: member })).json;
    type Ctx = { key: string };
    const asMember = (await stub().summaryContext("companies", co.id, memberView())) as unknown as Ctx;
    const asAdmin = (await stub().summaryContext("companies", co.id, { userId: ownerId, isAdmin: true })) as unknown as Ctx;
    expect(asMember.key).not.toBe(asAdmin.key);
    expect(asMember.key).toContain(`u:${memberId}`);
  });
});

describe("sequence enrollments (issue 30)", () => {
  let seqId: string;
  let theirPerson: string;
  let enrollmentId: string;

  beforeAll(async () => {
    seqId = (await api(w("/sequences"), { body: { name: "Drip", auto_send: true, timezone: "UTC", weekdays_only: false, send_start_hour: 0, send_end_hour: 24, steps: [{ delay_days: 0, subject: "Hi", body: "Hello" }] }, session: owner })).json.id;
    theirPerson = (await api(w("/people"), { body: { first_name: "Theirs", email: "theirs-seq@vis.example", owner_id: ownerId }, session: owner })).json.id;
    enrollmentId = (await api(w(`/sequences/${seqId}/enroll`), { body: { person_id: theirPerson }, session: owner })).json.id;
    await api(w(`/sequences/enrollments/${enrollmentId}`), { method: "PATCH", body: { status: "paused" }, session: owner });
  });

  it("members can't pause, resume or send for a person they can't see", async () => {
    expect((await api(w(`/sequences/enrollments/${enrollmentId}`), { method: "PATCH", body: { status: "active" }, session: member })).status).toBe(404);
    expect((await api(w(`/sequences/enrollments/${enrollmentId}/send-next`), { body: {}, session: member })).status).toBe(404);
  });

  it("resuming needs the send-email permission; pausing doesn't", async () => {
    const mine = (await api(w("/people"), { body: { first_name: "Mine", email: "mine-seq@vis.example", owner_id: memberId }, session: member })).json.id;
    const e = (await api(w(`/sequences/${seqId}/enroll`), { body: { person_id: mine }, session: member })).json.id;
    await setPerms({ send_email: false });
    try {
      expect((await api(w(`/sequences/enrollments/${e}`), { method: "PATCH", body: { status: "paused" }, session: member })).status).toBe(200);
      expect((await api(w(`/sequences/enrollments/${e}`), { method: "PATCH", body: { status: "active" }, session: member })).status).toBe(403);
    } finally {
      await setPerms({ send_email: true });
    }
  });

  it("API keys can't enroll people or send steps", async () => {
    const key = (await api(w("/api-keys"), { body: { name: "Seq", role: "member" }, session: owner })).json.key as string;
    const res = await exports.default.fetch(`${ORIGIN}/api${w(`/sequences/${seqId}/enroll`)}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ person_id: theirPerson }),
    });
    expect(res.status).toBe(403);
  });

  it("the hourly run pauses enrollments whose sender has left the workspace instead of mailing as them", async () => {
    const leaver = await signIn(uniqueEmail("vis-leaver"));
    const leaverId = await join(leaver, "member");
    const p = (await api(w("/people"), { body: { first_name: "Orphan", email: "orphan-seq@vis.example", owner_id: leaverId }, session: leaver })).json.id;
    const e = (await api(w(`/sequences/${seqId}/enroll`), { body: { person_id: p }, session: leaver })).json.id;
    expect((await api(w(`/members/${leaverId}`), { method: "DELETE", session: owner })).status).toBe(204);
    const sent = [] as unknown[];
    const orig = env.EMAIL.send;
    env.EMAIL.send = (async (m: unknown) => {
      sent.push(m);
      return { messageId: "x" };
    }) as typeof env.EMAIL.send;
    try {
      await runWorkspaceSequences(env, wid, Date.now() + 60_000);
    } finally {
      env.EMAIL.send = orig;
    }
    const rows = (await api(w(`/people/${p}/enrollments`), { session: owner })).json.items as { id: string; status: string; current_step: number }[];
    expect(rows.find((r) => r.id === e)).toMatchObject({ status: "paused", current_step: 0 });
  });
});

describe("other owner-only leaks (issue 31)", () => {
  it("accepting or dismissing a suggestion on a record you can't see is refused", async () => {
    const p = (await api(w("/people"), { body: { first_name: "Sug", owner_id: ownerId }, session: owner })).json.id;
    await runInDurableObject(stub(), (_i, state) => {
      state.storage.sql.exec(
        `INSERT INTO suggestions (id, activity_id, object_type, object_id, kind, payload, created_at) VALUES ('01J00000000000000000000SG1', NULL, 'people', ?, 'update_field', ?, 1)`,
        p,
        JSON.stringify({ field: "title", value: "Planted" }),
      );
    });
    expect((await api(w("/suggestions/01J00000000000000000000SG1/accept"), { body: {}, session: member })).status).toBe(404);
    expect((await api(w("/suggestions/01J00000000000000000000SG1/dismiss"), { body: {}, session: member })).status).toBe(404);
    expect((await api(w(`/people/${p}`), { session: owner })).json.title).toBeNull();
    expect((await api(w("/suggestions/01J00000000000000000000SG1/dismiss"), { body: {}, session: owner })).status).toBe(200);
  });

  it("a member can't email a quote on a deal they can't see", async () => {
    const person = (await api(w("/people"), { body: { first_name: "Buyer", email: "buyer@vis.example", owner_id: ownerId }, session: owner })).json.id;
    const deal = (await api(w("/deals"), { body: { name: "Their Deal", person_id: person, owner_id: ownerId }, session: owner })).json.id;
    const quote = (await api(w("/quotes"), { body: { deal_id: deal, title: "Q" }, session: owner })).json.id;
    const res = await api(w(`/quotes/${quote}/send`), { body: { subject: "Your quote", message: "See attached" }, session: member });
    expect(res.status).toBe(403);
  });

  it("Today and the calendar feed leave out unassigned work for owner-only members", async () => {
    const t = (await api(w("/tasks"), { body: { title: "Nobody's task", due_at: Date.now() - 2 * 86_400_000 }, session: owner })).json;
    await api(w(`/tasks/${t.id}`), { method: "PATCH", body: { assignee_id: null }, session: owner });
    const ownerToday = (await api(w("/today"), { session: owner })).json;
    expect(ownerToday.overdue.some((t: { title: string }) => t.title === "Nobody's task")).toBe(true);
    const memberToday = (await api(w("/today"), { session: member })).json;
    expect(memberToday.overdue.some((t: { title: string }) => t.title === "Nobody's task")).toBe(false);

    const feed = (await api(w("/calendar-feed"), { body: {}, session: member })).json.url as string;
    const path = new URL(feed).pathname.replace(/^\/api/, "");
    const ics = await api(path);
    expect(ics.status).toBe(200);
    expect(String(ics.json)).not.toContain("Nobody's task");
  });

  it("a calendar feed stops working when its owner leaves the workspace", async () => {
    const leaver = await signIn(uniqueEmail("vis-cal"));
    const leaverId = await join(leaver, "member");
    const url = (await api(w("/calendar-feed"), { body: {}, session: leaver })).json.url as string;
    const path = new URL(url).pathname.replace(/^\/api/, "");
    expect((await api(path)).status).toBe(200);
    await api(w(`/members/${leaverId}`), { method: "DELETE", session: owner });
    expect((await api(path)).status).toBe(404);
  });

  it("the leaderboard shows owner-only members just their own numbers", async () => {
    const asMember = (await api(w("/leaderboard"), { session: member })).json.reps as { user_id: string }[];
    expect(asMember.map((r) => r.user_id)).toEqual([memberId]);
    const asOwner = (await api(w("/leaderboard"), { session: owner })).json.reps as { user_id: string }[];
    expect(asOwner.length).toBeGreaterThan(1);
  });
});
