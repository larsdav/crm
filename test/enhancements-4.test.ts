/**
 * End-to-end tests for task editing/deletion, Trash recovery, editable/pinned
 * timeline activities & filters, deals board owner/tag filtering, deal-linked
 * outbound emails, and per-event notification preferences.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { api, createWorkspace, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let ownerId: string;
let member: Session;
let memberId: string;
let viewer: Session;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;

async function inviteAndJoin(email: string, role: "admin" | "member" | "viewer"): Promise<{ session: Session; id: string }> {
  const inv = await api(w("/invites"), { body: { email, role }, session: owner });
  expect(inv.status).toBe(201);
  const token = new URL(inv.json.dev_link).hash.replace("#token=", "");
  const session = await signIn(email);
  const acc = await api("/invites/accept", { body: { token }, session });
  expect(acc.status).toBe(200);
  const me = await api("/me", { session });
  return { session, id: me.json.user.id as string };
}

beforeAll(async () => {
  owner = await signIn(uniqueEmail("enh4-owner"));
  ownerId = (await api("/me", { session: owner })).json.user.id as string;
  wid = await createWorkspace(owner, "Enhancements 4 Co");

  const m = await inviteAndJoin(uniqueEmail("enh4-member"), "member");
  member = m.session;
  memberId = m.id;

  const v = await inviteAndJoin(uniqueEmail("enh4-viewer"), "viewer");
  viewer = v.session;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Task editing, rescheduling, deletion, and Trash recovery", () => {
  it("edits task fields, reschedules due_at, soft-deletes into Trash, and restores cleanly", async () => {
    const due1 = Date.now() + 86_400_000;
    const created = await api(w("/tasks"), {
      body: { title: "Send proposal", notes: "Include pricing tier B", due_at: due1, assignee_id: ownerId },
      session: owner,
    });
    expect(created.status).toBe(201);
    const taskId = created.json.id as string;

    // Edit title, notes, due date (snooze +2 days), recurrence.
    const due2 = due1 + 2 * 86_400_000;
    const edited = await api(w(`/tasks/${taskId}`), {
      method: "PATCH",
      body: { title: "Send revised proposal", notes: "Added annual discount", due_at: due2, recurrence: "weekly" },
      session: owner,
    });
    expect(edited.status).toBe(200);
    expect(edited.json.title).toBe("Send revised proposal");
    expect(edited.json.notes).toBe("Added annual discount");
    expect(edited.json.due_at).toBe(due2);
    expect(edited.json.recurrence).toBe("weekly");

    // Soft-delete task and a person so Trash shows multiple object types.
    const person = (await api(w("/people"), { body: { first_name: "Deleted", last_name: "Contact", email: "deleted@example.org" }, session: owner })).json;
    expect((await api(w(`/tasks/${taskId}`), { method: "DELETE", session: owner })).status).toBe(204);
    expect((await api(w(`/people/${person.id}`), { method: "DELETE", session: owner })).status).toBe(204);

    // Viewer cannot access Trash.
    expect((await api(w("/trash"), { session: viewer })).status).toBe(403);

    // Trash lists both deleted items sorted newest-first.
    const trash = await api(w("/trash"), { session: owner });
    expect(trash.status).toBe(200);
    const ids = (trash.json.items as { id: string; type: string; title: string }[]).map((x) => `${x.type}:${x.id}`);
    expect(ids).toContain(`tasks:${taskId}`);
    expect(ids).toContain(`people:${person.id}`);

    // Restore the task and verify it leaves Trash and reappears in /tasks.
    const restored = await api(w(`/tasks/${taskId}/restore`), { method: "POST", session: owner });
    expect(restored.status).toBe(200);
    expect(restored.json.title).toBe("Send revised proposal");

    const trashAfter = await api(w("/trash"), { session: owner });
    const afterIds = (trashAfter.json.items as { id: string; type: string }[]).map((x) => `${x.type}:${x.id}`);
    expect(afterIds).not.toContain(`tasks:${taskId}`);
    expect(afterIds).toContain(`people:${person.id}`);
  });

  it("enforces owner_only visibility on Trash listing and record restore", async () => {
    const ownerDeal = (await api(w("/deals"), { body: { name: "Owner Secret Deal", owner_id: ownerId }, session: owner })).json;
    const memberDeal = (await api(w("/deals"), { body: { name: "Member Own Deal", owner_id: memberId }, session: member })).json;

    expect((await api(w(`/deals/${ownerDeal.id}`), { method: "DELETE", session: owner })).status).toBe(204);
    expect((await api(w(`/deals/${memberDeal.id}`), { method: "DELETE", session: member })).status).toBe(204);

    // Enable owner_only visibility mode.
    expect((await api(w("/visibility-settings"), { method: "PUT", body: { visibility_mode: "owner_only" }, session: owner })).status).toBe(200);

    try {
      const memberTrash = await api(w("/trash"), { session: member });
      expect(memberTrash.status).toBe(200);
      const memberTrashIds = (memberTrash.json.items as { id: string }[]).map((i) => i.id);
      expect(memberTrashIds).toContain(memberDeal.id);
      expect(memberTrashIds).not.toContain(ownerDeal.id);

      // Member cannot restore owner's deleted deal or read its timeline.
      expect((await api(w(`/deals/${ownerDeal.id}/restore`), { method: "POST", session: member })).status).toBe(403);
      expect((await api(w(`/deals/${ownerDeal.id}/timeline`), { session: member })).status).toBe(403);
    } finally {
      await api(w("/visibility-settings"), { method: "PUT", body: { visibility_mode: "workspace" }, session: owner });
    }
  });
});

describe("Timeline editing, pinning, and type filters", () => {
  it("edits notes/calls, pins/unpins activities, filters by type, and blocks editing emails/system events", async () => {
    const deal = (await api(w("/deals"), { body: { name: "Timeline Deal" }, session: owner })).json;
    const note = (await api(w("/notes"), { body: { target_type: "deals", target_id: deal.id, body: "Initial discovery note", type: "note" }, session: owner })).json;
    const call = (await api(w("/notes"), { body: { target_type: "deals", target_id: deal.id, body: "Spoke with VP of Sales", type: "call" }, session: owner })).json;

    // Edit note body and pin it.
    const edited = await api(w(`/activities/${note.id}`), {
      method: "PATCH",
      body: { body: "Updated discovery note with budget", pinned: true },
      session: owner,
    });
    expect(edited.status).toBe(200);
    expect(edited.json.body).toBe("Updated discovery note with budget");
    expect(edited.json.pinned).toBe(1);
    expect(edited.json.updated_at).toBeTypeOf("number");

    // Viewer cannot patch activities.
    expect((await api(w(`/activities/${note.id}`), { method: "PATCH", body: { pinned: false }, session: viewer })).status).toBe(403);

    // Full timeline returns pinned_items with the pinned note.
    const full = await api(w(`/deals/${deal.id}/timeline`), { session: owner });
    expect(full.status).toBe(200);
    expect((full.json.pinned_items as { id: string }[]).map((a) => a.id)).toContain(note.id);

    // Filter by calls_meetings returns only the call (and no pinned note).
    const callsOnly = await api(w(`/deals/${deal.id}/timeline?type=calls_meetings`), { session: owner });
    expect(callsOnly.status).toBe(200);
    const callIds = (callsOnly.json.items as { id: string; type: string }[]).map((a) => a.id);
    expect(callIds).toContain(call.id);
    expect(callIds).not.toContain(note.id);
    expect(callsOnly.json.pinned_items).toEqual([]);

    // Filter by system returns system events and rejects editing them.
    const sysOnly = await api(w(`/deals/${deal.id}/timeline?type=system`), { session: owner });
    expect(sysOnly.status).toBe(200);
    const sysActivity = (sysOnly.json.items as { id: string; type: string }[])[0];
    if (sysActivity) {
      const badSys = await api(w(`/activities/${sysActivity.id}`), { method: "PATCH", body: { pinned: true }, session: owner });
      expect(badSys.status).toBe(422);
    }

    // Invalid timeline type filter is rejected.
    expect((await api(w(`/deals/${deal.id}/timeline?type=bogus`), { session: owner })).status).toBe(422);

    // Unpin works.
    const unpinned = await api(w(`/activities/${note.id}`), { method: "PATCH", body: { pinned: false }, session: owner });
    expect(unpinned.status).toBe(200);
    expect(unpinned.json.pinned).toBe(0);
  });
});

describe("Deals board filtering by owner and tag + emailing from Deal page", () => {
  it("filters deals by owner_id and tag_id on the deals list/board query", async () => {
    const pipes = (await api(w("/pipelines"), { session: owner })).json.items as { id: string }[];
    const pipeId = pipes[0].id;
    const tag = (await api(w("/tags"), { body: { name: "Enterprise", color: "indigo" }, session: owner })).json;

    const d1 = (await api(w("/deals"), { body: { name: "Owner Ent Deal", pipeline_id: pipeId, owner_id: ownerId }, session: owner })).json;
    const d2 = (await api(w("/deals"), { body: { name: "Member Ent Deal", pipeline_id: pipeId, owner_id: memberId }, session: owner })).json;
    const d3 = (await api(w("/deals"), { body: { name: "Owner Untagged Deal", pipeline_id: pipeId, owner_id: ownerId }, session: owner })).json;

    expect((await api(w(`/deals/${d1.id}/tags`), { method: "PUT", body: { tag_ids: [tag.id] }, session: owner })).status).toBe(200);
    expect((await api(w(`/deals/${d2.id}/tags`), { method: "PUT", body: { tag_ids: [tag.id] }, session: owner })).status).toBe(200);

    const byOwnerAndTag = await api(w(`/deals?pipeline_id=${pipeId}&owner_id=${ownerId}&tag_id=${tag.id}`), { session: owner });
    expect(byOwnerAndTag.status).toBe(200);
    const matchedIds = (byOwnerAndTag.json.items as { id: string }[]).map((d) => d.id);
    expect(matchedIds).toContain(d1.id);
    expect(matchedIds).not.toContain(d2.id);
    expect(matchedIds).not.toContain(d3.id);
  });

  it("sends email from a Deal page to a buying-committee contact and logs on both contact and deal timelines", async () => {
    const sendSpy = vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "<deal-email-1@test>" } as never);
    const primary = (await api(w("/people"), { body: { first_name: "Priya", last_name: "Lead", email: "priya@prospect.example" }, session: owner })).json;
    const secondary = (await api(w("/people"), { body: { first_name: "Sam", last_name: "Finance", email: "sam@prospect.example" }, session: owner })).json;
    const deal = (await api(w("/deals"), { body: { name: "Multi-contact Deal", person_id: primary.id }, session: owner })).json;

    // Link secondary contact via buying committee.
    expect((await api(w(`/deals/${deal.id}/contacts`), { body: { person_id: secondary.id, role: "Finance" }, session: owner })).status).toBe(201);

    // GET /deals/:id exposes primary person_email as well as related.contacts.
    const dealFull = (await api(w(`/deals/${deal.id}`), { session: owner })).json;
    expect(dealFull.person_email).toBe("priya@prospect.example");
    expect((dealFull.related.contacts as { email: string }[]).map((c) => c.email)).toContain("sam@prospect.example");

    // Send email to the secondary contact directly from this Deal page.
    const emailRes = await api(w("/emails"), {
      body: { person_id: secondary.id, deal_id: deal.id, subject: "Invoice details", body: "Hi Sam, attaching W-9." },
      session: owner,
    });
    expect(emailRes.status).toBe(201);
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // Logged emails cannot have their body edited (but can be pinned).
    expect((await api(w(`/activities/${emailRes.json.id}`), { method: "PATCH", body: { body: "Tampered" }, session: owner })).status).toBe(422);
    expect((await api(w(`/activities/${emailRes.json.id}`), { method: "PATCH", body: { pinned: true }, session: owner })).status).toBe(200);

    // Appears on BOTH the deal's timeline and the contact's timeline.
    const dealTimeline = await api(w(`/deals/${deal.id}/timeline?type=email`), { session: owner });
    const personTimeline = await api(w(`/people/${secondary.id}/timeline?type=email`), { session: owner });
    expect((dealTimeline.json.items as { id: string }[]).map((a) => a.id)).toContain(emailRes.json.id);
    expect((personTimeline.json.items as { id: string }[]).map((a) => a.id)).toContain(emailRes.json.id);
  });
});

describe("Per-event notification preferences", () => {
  it("persists notify_prefs on /me and respects mention_email and task_email toggles", async () => {
    // Defaults are all enabled.
    const before = await api("/me", { session: member });
    expect(before.status).toBe(200);
    expect(before.json.user.notify_prefs).toEqual({
      mention_email: true,
      task_email: true,
      quote_email: true,
    });

    // Disable mention_email and task_email for member.
    const upd = await api("/me/preferences", {
      method: "PATCH",
      body: { notify_prefs: { mention_email: false, task_email: false } },
      session: member,
    });
    expect(upd.status).toBe(200);

    const after = await api("/me", { session: member });
    expect(after.json.user.notify_prefs).toEqual({
      mention_email: false,
      task_email: false,
      quote_email: true,
    });

    const emailSpy = vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "<noop@test>" } as never);
    const deal = (await api(w("/deals"), { body: { name: "Notify Prefs Deal" }, session: owner })).json;
    const handle = member.email.split("@")[0];

    // Mention member in a note: in-app notification created, NO email sent.
    expect((await api(w("/notes"), { body: { target_type: "deals", target_id: deal.id, body: `Looping in @${handle}` }, session: owner })).status).toBe(201);
    // Assign a task to member: NO email sent while task_email is false.
    expect((await api(w("/tasks"), { body: { title: "Review contract", assignee_id: memberId }, session: owner })).status).toBe(201);
    expect(emailSpy).not.toHaveBeenCalled();

    // In-app notifications still exist for member.
    const notifs = await api(w("/notifications"), { session: member });
    expect(notifs.status).toBe(200);
    const types = (notifs.json.items as { type: string }[]).map((n) => n.type);
    expect(types).toContain("mention");
    expect(types).toContain("task_assigned");

    // Re-enable task_email and assign another task -> email IS sent.
    await api("/me/preferences", { method: "PATCH", body: { notify_prefs: { task_email: true } }, session: member });
    expect((await api(w("/tasks"), { body: { title: "Call buyer", assignee_id: memberId }, session: owner })).status).toBe(201);
    expect(emailSpy).toHaveBeenCalledTimes(1);
  });
});
