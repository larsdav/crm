import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;

async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeout = 20_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function logEmail(from: string, to: string[], subject: string, text: string, id: string) {
  const me = await api("/me", { session: owner });
  return env.WORKSPACE.getByName(wid).logEmail(
    {
      message_id: id,
      subject,
      text,
      from: { email: from, name: null },
      to: to.map((email) => ({ email })),
      cc: [],
      forwarded: [],
      occurred_at: Date.now(),
      raw_key: `emails/${wid}/${id}.eml`,
      member_emails: [owner.email],
      ignore_addresses: [],
    },
    { id: me.json.user.id },
  );
}

beforeAll(async () => {
  owner = await signIn(uniqueEmail("owner"));
  wid = await createWorkspace(owner, "Privacy Co");
});

describe("erasing a person", () => {
  it("deletes their private emails, redacts shared ones, and scrubs history", async () => {
    await env.FILES.put(`emails/${wid}/solo-1.eml`, "raw solo");
    await env.FILES.put(`emails/${wid}/group-1.eml`, "raw group");
    await logEmail("erin@subject.example", [owner.email], "Just me", "Hi, it's Erin (erin@subject.example).", "solo-1");
    await logEmail(owner.email, ["erin@subject.example", "kept@other.example"], "Group thread", "Looping in erin@subject.example and kept.", "group-1");
    const erin = (await api(w("/search?q=erin"), { session: owner })).json.items.find((h: any) => h.object_type === "people");
    await api(w(`/people/${erin.object_id}`), { method: "PATCH", body: { phone: "+1 555 0199" }, session: owner });

    // Subject access export first.
    const res = await exports.default.fetch(`${ORIGIN}/api${w(`/people/${erin.object_id}/privacy-export`)}`, { headers: { cookie: owner.cookie } });
    const exported = (await res.json()) as any;
    expect(exported.person.email).toBe("erin@subject.example");
    expect(exported.activities).toHaveLength(2);

    const erased = await api(w(`/people/${erin.object_id}/erase`), { method: "POST", session: owner });
    expect(erased.json).toMatchObject({ ok: true, activities_deleted: 1, activities_redacted: 1 });

    expect((await api(w(`/people/${erin.object_id}`), { session: owner })).status).toBe(404);
    // Files are purged from the queue (retried until done), so allow it a moment.
    await waitFor(async () => (await env.FILES.get(`emails/${wid}/solo-1.eml`)) === null);
    expect(await env.FILES.get(`emails/${wid}/group-1.eml`)).not.toBeNull();

    // The shared email survives for the other participant, without Erin.
    const kept = (await api(w("/search?q=kept"), { session: owner })).json.items.find((h: any) => h.object_type === "people");
    const tl = await api(w(`/people/${kept.object_id}/timeline`), { session: owner });
    const group = tl.json.items.find((a: any) => a.subject === "Group thread");
    expect(group.body).not.toContain("erin@subject.example");
    expect(JSON.stringify(group.metadata)).not.toContain("erin@subject.example");
    expect((await api(w("/search?q=erin"), { session: owner })).json.items).toHaveLength(0);

    // Audit history keeps that an erasure happened, but no personal data.
    const audit = await api(w("/audit"), { session: owner });
    const about = audit.json.items.filter((e: any) => e.object_id === erin.object_id);
    expect(about.some((e: any) => e.type === "erased")).toBe(true);
    expect(JSON.stringify(about)).not.toContain("555 0199");
  }, 30_000);

  it("requires an admin", async () => {
    const memberEmail = uniqueEmail("m");
    const inv = await api(w("/invites"), { body: { email: memberEmail, role: "member" }, session: owner });
    const member = await signIn(memberEmail);
    await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: member });
    const p = await api(w("/people"), { body: { first_name: "Protected" }, session: owner });
    expect((await api(w(`/people/${p.json.id}/erase`), { method: "POST", session: member })).status).toBe(403);
  });
});

describe("ownership, workspace and account deletion", () => {
  it("transfers ownership, blocks deleting an account that owns a shared workspace, then deletes cleanly", async () => {
    const a = await signIn(uniqueEmail("alice"));
    const bEmail = uniqueEmail("bob");
    const shared = await createWorkspace(a, "Shared");
    const solo = await createWorkspace(a, "Solo");
    const inv = await api(`/w/${shared}/invites`, { body: { email: bEmail, role: "member" }, session: a });
    const b = await signIn(bEmail);
    await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: b });
    const bobId = (await api("/me", { session: b })).json.user.id;

    // Can't delete the account while owning a workspace others use.
    const blocked = await api("/me", { method: "DELETE", body: { confirm_email: a.email }, session: a });
    expect(blocked.status).toBe(409);
    expect(blocked.json.detail).toContain('"Shared"');

    expect((await api(`/w/${shared}/transfer-ownership`, { body: { user_id: bobId }, session: a })).status).toBe(200);
    const bobView = (await api("/me", { session: b })).json.workspaces.find((x: any) => x.id === shared);
    expect(bobView.role).toBe("owner");

    // Wrong confirmation is refused.
    expect((await api("/me", { method: "DELETE", body: { confirm_email: "nope@x.example" }, session: a })).status).toBe(422);
    const del = await api("/me", { method: "DELETE", body: { confirm_email: a.email }, session: a });
    expect(del.json).toMatchObject({ ok: true, workspaces_deleted: 1 });
    expect((await api("/me", { session: a })).status).toBe(401);
    // Bob keeps the shared workspace; the solo one is gone.
    expect((await api(`/w/${shared}/people`, { session: b })).status).toBe(200);
    expect((await env.DB.prepare(`SELECT 1 FROM workspaces WHERE id = ?`).bind(solo).first())).toBeNull();
  });

  it("deletes a workspace and purges its files after typing its name", async () => {
    const ws = await createWorkspace(owner, "Doomed");
    await env.FILES.put(`emails/${ws}/x.eml`, "raw");
    await env.FILES.put(`backups/${ws}/2026-11-01/manifest.json`, "{}");
    await env.FILES.put(`quotes/${ws}/Q1/v1.pdf`, "%PDF");
    await api(`/w/${ws}/people`, { body: { first_name: "Gone" }, session: owner });
    expect((await api(`/w/${ws}`, { method: "DELETE", body: { confirm_name: "doomed" }, session: owner })).status).toBe(422);
    expect((await api(`/w/${ws}`, { method: "DELETE", body: { confirm_name: "Doomed" }, session: owner })).status).toBe(202);
    expect((await api(`/w/${ws}/people`, { session: owner })).status).toBe(404);
    await waitFor(async () => (await env.FILES.list({ prefix: `emails/${ws}/` })).objects.length === 0 && (await env.FILES.list({ prefix: `backups/${ws}/` })).objects.length === 0 && (await env.FILES.list({ prefix: `quotes/${ws}/` })).objects.length === 0);
  });
});
