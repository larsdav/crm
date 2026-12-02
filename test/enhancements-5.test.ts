/**
 * End-to-end tests for security hardening (owner_only visibility parity,
 * Trash permanent deletion / 30-day purge, active session management),
 * email signature & attachments, timeline mention-edit notifications & backdating,
 * unassigned/stale filters, bulk task updates, and OpenAPI sync.
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let ownerId: string;
let member: Session;
let memberId: string;
let memberEmail: string;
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

async function uploadAttachment(session: Session, type: string, recordId: string, filename = "proposal.pdf", content = "%PDF-1.4 test") {
  const form = new FormData();
  form.append("file", new File([content], filename, { type: "application/pdf" }));
  const res = await exports.default.fetch(`${ORIGIN}/api${w(`/${type}/${recordId}/attachments`)}`, {
    method: "POST",
    headers: { origin: ORIGIN, cookie: session.cookie },
    body: form,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json: json as any };
}

beforeAll(async () => {
  owner = await signIn(uniqueEmail("enh5-owner"));
  ownerId = (await api("/me", { session: owner })).json.user.id as string;
  wid = await createWorkspace(owner, "Enhancements 5 Co");

  memberEmail = uniqueEmail("enh5-member");
  const m = await inviteAndJoin(memberEmail, "member");
  member = m.session;
  memberId = m.id;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("owner_only visibility parity across all endpoints and MCP", () => {
  it("blocks non-admin members from notes, activities, merge, attachments, tags, deal contacts, playbooks, emails, bulk, export, and MCP on others' records", async () => {
    const ownerPerson = (await api(w("/people"), {
      body: { first_name: "Alice", last_name: "OwnerContact", email: "alice-owner@example.org", owner_id: ownerId },
      session: owner,
    })).json;
    const ownerPerson2 = (await api(w("/people"), {
      body: { first_name: "Bob", last_name: "OwnerContact2", email: "bob-owner@example.org", owner_id: ownerId },
      session: owner,
    })).json;
    const memberPerson = (await api(w("/people"), {
      body: { first_name: "Cara", last_name: "MemberContact", email: "cara-member@example.org", owner_id: memberId },
      session: member,
    })).json;
    const ownerDeal = (await api(w("/deals"), {
      body: { name: "Owner Secret Deal", person_id: ownerPerson.id, owner_id: ownerId },
      session: owner,
    })).json;
    const memberDeal = (await api(w("/deals"), {
      body: { name: "Member Own Deal", person_id: memberPerson.id, owner_id: memberId },
      session: member,
    })).json;

    // Seed an attachment, note, and tag on owner's deal.
    const att = await uploadAttachment(owner, "deals", ownerDeal.id, "secret.pdf", "%PDF-1.4 secret");
    expect(att.status).toBe(201);
    const ownerNote = (await api(w("/notes"), {
      body: { type: "note", body: "Confidential pricing", target_type: "deals", target_id: ownerDeal.id },
      session: owner,
    })).json;
    const tag = (await api(w("/tags"), { body: { name: "VIP", color: "indigo" }, session: owner })).json;

    // Create an owner API key (API keys are capped at member/viewer role).
    const keyRes = await api(w("/api-keys"), { body: { name: "Owner Key", role: "member" }, session: owner });
    expect(keyRes.status).toBe(201);

    // Enable owner_only visibility mode.
    expect((await api(w("/visibility-settings"), { method: "PUT", body: { visibility_mode: "owner_only" }, session: owner })).status).toBe(200);

    try {
      // 1. Notes & activities
      expect((await api(w("/notes"), {
        body: { type: "note", body: "Snooping", target_type: "deals", target_id: ownerDeal.id },
        session: member,
      })).status).toBe(403);
      expect((await api(w(`/activities/${ownerNote.id}`), { method: "DELETE", session: member })).status).toBe(403);

      // 2. Merge
      expect((await api(w(`/people/${memberPerson.id}/merge`), {
        body: { duplicate_id: ownerPerson.id },
        session: member,
      })).status).toBe(403);
      expect((await api(w(`/people/${ownerPerson.id}/merge`), {
        body: { duplicate_id: ownerPerson2.id },
        session: member,
      })).status).toBe(403);

      // 3. Attachments (upload, download, delete)
      expect((await uploadAttachment(member, "deals", ownerDeal.id, "intrude.pdf")).status).toBe(403);
      expect((await api(w(`/attachments/${att.json.id}`), { session: member })).status).toBe(403);
      expect((await api(w(`/attachments/${att.json.id}`), { method: "DELETE", session: member })).status).toBe(403);

      // 4. Tags on another user's record
      expect((await api(w(`/deals/${ownerDeal.id}/tags`), {
        method: "PUT",
        body: { tag_ids: [tag.id] },
        session: member,
      })).status).toBe(403);

      // 5. Deal buying committee contacts
      expect((await api(w(`/deals/${ownerDeal.id}/contacts`), {
        body: { person_id: memberPerson.id, role: "Champion" },
        session: member,
      })).status).toBe(403);

      // 6. Deal playbook
      expect((await api(w(`/deals/${ownerDeal.id}/playbook`), { session: member })).status).toBe(403);

      // 7. Outbound emails to another user's person or using another user's attachment
      expect((await api(w("/emails"), {
        body: { person_id: ownerPerson.id, subject: "Hi", body: "Snooping" },
        session: member,
      })).status).toBe(403);
      expect((await api(w("/emails"), {
        body: { person_id: memberPerson.id, subject: "Hi", body: "Attach", attachment_ids: [att.json.id] },
        session: member,
      })).status).toBe(403);

      // 8. Bulk actions skip/fail records the member cannot see
      const bulk = await api(w("/bulk/deals"), {
        body: { action: "update", ids: [ownerDeal.id, memberDeal.id], patch: { lost_reason: "test" } },
        session: member,
      });
      expect(bulk.status).toBe(200);
      expect(bulk.json.updated).toBe(1);
      expect(bulk.json.failed).toBe(1);

      // 9. CSV export only includes member's own deals
      const csv = await api(w("/export/deals.csv"), { session: member });
      expect(csv.status).toBe(200);
      expect(String(csv.json)).toContain("Member Own Deal");
      expect(String(csv.json)).not.toContain("Owner Secret Deal");

      // 10. MCP tools enforce visibility for a member-owned API key (insert a key directly for member)
      const mcpCall = async (token: string, name: string, args: Record<string, unknown>) => {
        const res = await exports.default.fetch(`${ORIGIN}/api${w("/mcp")}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        });
        return res.json() as Promise<any>;
      };

      const mcpList = await mcpCall(keyRes.json.key, "list_records", { type: "deals" });
      const listedDeals = JSON.parse(mcpList.result.content[0].text) as { id: string }[];
      expect(listedDeals.map((d) => d.id)).not.toContain(ownerDeal.id);
      expect(listedDeals.map((d) => d.id)).not.toContain(memberDeal.id);

      const mcpGet = await mcpCall(keyRes.json.key, "get_record", { type: "deals", id: ownerDeal.id });
      expect(mcpGet.result.isError).toBe(true);

      const mcpNote = await mcpCall(keyRes.json.key, "create_note", {
        body: "MCP snoop",
        target_type: "deals",
        target_id: ownerDeal.id,
      });
      expect(mcpNote.result.isError).toBe(true);

      // Owner's browser session (admin) retains full access to all deals; member sees only their own.
      expect((await api(w(`/deals/${memberDeal.id}/playbook`), { session: owner })).status).toBe(200);
      const ownerDeals = (await api(w("/deals"), { session: owner })).json.items as { id: string }[];
      expect(ownerDeals.map((d) => d.id)).toContain(ownerDeal.id);
      expect(ownerDeals.map((d) => d.id)).toContain(memberDeal.id);
      const memberDeals = (await api(w("/deals"), { session: member })).json.items as { id: string }[];
      expect(memberDeals.map((d) => d.id)).toContain(memberDeal.id);
      expect(memberDeals.map((d) => d.id)).not.toContain(ownerDeal.id);
    } finally {
      await api(w("/visibility-settings"), { method: "PUT", body: { visibility_mode: "workspace" }, session: owner });
    }
  });
});

describe("Trash permanent deletion, Empty Trash, and 30-day automatic purge", () => {
  it("allows admins to permanently delete one item or empty Trash, blocks non-admins, and purges expired trash after 30 days", async () => {
    const p1 = (await api(w("/people"), { body: { first_name: "Purge", last_name: "One", email: "p1@example.org" }, session: owner })).json;
    const p2 = (await api(w("/people"), { body: { first_name: "Purge", last_name: "Two", email: "p2@example.org" }, session: owner })).json;
    const p3 = (await api(w("/people"), { body: { first_name: "Purge", last_name: "Auto", email: "p3@example.org" }, session: owner })).json;

    const att = await uploadAttachment(owner, "people", p1.id, "bye.pdf", "%PDF-1.4 bye");
    expect(att.status).toBe(201);

    expect((await api(w(`/people/${p1.id}`), { method: "DELETE", session: owner })).status).toBe(204);
    expect((await api(w(`/people/${p2.id}`), { method: "DELETE", session: owner })).status).toBe(204);

    // Non-admin cannot permanently delete or empty Trash.
    expect((await api(w(`/trash/people/${p1.id}`), { method: "DELETE", session: member })).status).toBe(403);
    expect((await api(w("/trash"), { method: "DELETE", session: member })).status).toBe(403);

    // Admin permanently deletes p1.
    const delOne = await api(w(`/trash/people/${p1.id}`), { method: "DELETE", session: owner });
    expect(delOne.status).toBe(204);
    // Cannot restore p1 anymore.
    expect((await api(w(`/people/${p1.id}/restore`), { method: "POST", session: owner })).status).toBe(404);
    // Attachment is also gone.
    expect((await api(w(`/attachments/${att.json.id}`), { session: owner })).status).toBe(404);

    // Admin empties remaining Trash (p2).
    const emptied = await api(w("/trash"), { method: "DELETE", session: owner });
    expect(emptied.status).toBe(200);
    expect(emptied.json.deleted).toBeGreaterThanOrEqual(1);
    const trashNow = await api(w("/trash"), { session: owner });
    expect(trashNow.json.items).toEqual([]);

    // 30-day automatic purge: soft-delete p3, verify not purged at +10d, purged at +31d.
    expect((await api(w(`/people/${p3.id}`), { method: "DELETE", session: owner })).status).toBe(204);
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(wid));
    const early = await stub.purgeExpiredTrash(Date.now() + 10 * 86_400_000);
    expect(early.deleted).toBe(0);
    const expired = await stub.purgeExpiredTrash(Date.now() + 31 * 86_400_000);
    expect(expired.deleted).toBeGreaterThanOrEqual(1);
    expect((await api(w(`/people/${p3.id}/restore`), { method: "POST", session: owner })).status).toBe(404);
  });
});

describe("Active sessions listing and individual revocation", () => {
  it("lists sessions with current flag, hides raw hashes, revokes another session, and blocks API keys", async () => {
    const email = uniqueEmail("sessions-user");
    const s1 = await signIn(email);
    const s2 = await signIn(email);

    const list = await api("/me/sessions", { session: s1 });
    expect(list.status).toBe(200);
    const items = list.json.items as { id: string; device: string; current: boolean; id_hash?: string }[];
    expect(items.length).toBeGreaterThanOrEqual(2);
    expect(items.filter((x) => x.current)).toHaveLength(1);
    // Never expose raw session id_hash (64 hex chars); ref is 24 hex chars.
    for (const s of items) {
      expect(s.id).toMatch(/^[a-f0-9]{24}$/);
      expect(s.id_hash).toBeUndefined();
    }

    const other = items.find((x) => !x.current)!;
    const rev = await api(`/me/sessions/${other.id}`, { method: "DELETE", session: s1 });
    expect(rev.status).toBe(200);
    expect(rev.json.revoked_current).toBe(false);

    // Revoked session s2 is now rejected; s1 still works.
    expect((await api("/me", { session: s2 })).status).toBe(401);
    expect((await api("/me", { session: s1 })).status).toBe(200);

    // API keys cannot access /me/sessions.
    const keyRes = await api(w("/api-keys"), { body: { name: "Sess Block Key", role: "member" }, session: owner });
    const keyTry = await api("/me/sessions", { headers: { authorization: `Bearer ${keyRes.json.key}` } });
    expect([401, 403]).toContain(keyTry.status);
  });
});

describe("Email signature, email attachments, timeline polish, filters, bulk tasks, and OpenAPI", () => {
  it("saves email_signature and attaches CRM files to outbound emails", async () => {
    const sig = "Best,\nAlex Rivera\nClearline";
    const pref = await api("/me/preferences", { method: "PATCH", body: { email_signature: sig }, session: owner });
    expect(pref.status).toBe(200);
    const me = await api("/me", { session: owner });
    expect(me.json.user.email_signature).toBe(sig);

    const person = (await api(w("/people"), {
      body: { first_name: "Dana", email: "dana-att@example.org" },
      session: owner,
    })).json;
    const att = await uploadAttachment(owner, "people", person.id, "brochure.pdf", "%PDF-1.4 brochure");
    expect(att.status).toBe(201);

    const sent = await api(w("/emails"), {
      body: { person_id: person.id, subject: "Brochure attached", body: `Hi Dana,\n\nSee attached.\n\n--\n${sig}`, attachment_ids: [att.json.id] },
      session: owner,
    });
    expect(sent.status).toBe(201);
    expect(sent.json.metadata.attachments).toEqual(["brochure.pdf"]);
  });

  it("notifies only newly added @mentions on note edit and stores backdated occurred_at", async () => {
    const person = (await api(w("/people"), {
      body: { first_name: "Evan", email: "evan-tl@example.org" },
      session: owner,
    })).json;

    const backdated = Date.now() - 5 * 86_400_000;
    const note = await api(w("/notes"), {
      body: { type: "call", body: "Initial discovery call", occurred_at: backdated, target_type: "people", target_id: person.id },
      session: owner,
    });
    expect(note.status).toBe(201);
    expect(note.json.occurred_at).toBe(backdated);

    // Edit note to add @mention for member.
    const handle = memberEmail.split("@")[0];
    const beforeNotifs = (await api(w("/notifications"), { session: member })).json.items.length;
    const edit1 = await api(w(`/activities/${note.json.id}`), {
      method: "PATCH",
      body: { body: `Initial discovery call — cc @${handle}` },
      session: owner,
    });
    expect(edit1.status).toBe(200);
    const afterEdit1 = (await api(w("/notifications"), { session: member })).json.items.length;
    expect(afterEdit1).toBe(beforeNotifs + 1);

    // Edit note again keeping the same @mention — should NOT notify a second time.
    const edit2 = await api(w(`/activities/${note.json.id}`), {
      method: "PATCH",
      body: { body: `Initial discovery call updated — cc @${handle}` },
      session: owner,
    });
    expect(edit2.status).toBe(200);
    const afterEdit2 = (await api(w("/notifications"), { session: member })).json.items.length;
    expect(afterEdit2).toBe(afterEdit1);
  });

  it("filters unassigned and stale records, bulk-updates tasks, and documents new routes in OpenAPI", async () => {
    const unassignedDeal = (await api(w("/deals"), {
      body: { name: "Unassigned Deal", owner_id: null },
      session: owner,
    })).json;
    const ownedDeal = (await api(w("/deals"), {
      body: { name: "Owned Deal", owner_id: ownerId },
      session: owner,
    })).json;

    const unList = await api(w("/deals?owner_id=unassigned"), { session: owner });
    expect(unList.status).toBe(200);
    const unIds = (unList.json.items as { id: string }[]).map((d) => d.id);
    expect(unIds).toContain(unassignedDeal.id);
    expect(unIds).not.toContain(ownedDeal.id);

    // Newly updated deals are not stale (>14 days quiet).
    const staleList = await api(w("/deals?stale_days=14"), { session: owner });
    expect(staleList.status).toBe(200);
    expect((staleList.json.items as { id: string }[]).map((d) => d.id)).not.toContain(ownedDeal.id);

    // Bulk task update (done + due_at snooze)
    const t1 = (await api(w("/tasks"), { body: { title: "Bulk Task 1" }, session: owner })).json;
    const t2 = (await api(w("/tasks"), { body: { title: "Bulk Task 2" }, session: owner })).json;
    const newDue = Date.now() + 3 * 86_400_000;
    const bulkTasks = await api(w("/bulk/tasks"), {
      body: { action: "update", ids: [t1.id, t2.id], patch: { done: true, due_at: newDue } },
      session: owner,
    });
    expect(bulkTasks.status).toBe(200);
    expect(bulkTasks.json.updated).toBe(2);

    const doneTasks = await api(w("/tasks?status=done"), { session: owner });
    const doneMap = new Map((doneTasks.json.items as { id: string; due_at: number | null }[]).map((t) => [t.id, t.due_at]));
    expect(doneMap.get(t1.id)).toBe(newDue);
    expect(doneMap.get(t2.id)).toBe(newDue);

    // OpenAPI document includes new routes.
    const openapi = await api("/openapi.json");
    expect(openapi.status).toBe(200);
    expect(openapi.json.paths["/w/{workspace_id}/trash"]).toBeDefined();
    expect(openapi.json.paths["/w/{workspace_id}/activities/{id}"]).toBeDefined();
    expect(openapi.json.paths["/w/{workspace_id}/emails"]).toBeDefined();
  });
});
