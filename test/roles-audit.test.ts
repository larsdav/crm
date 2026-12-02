/**
 * Finer roles (admins switch individual powers off for members) and the audit log screen's
 * server side: filters, paging and the CSV download.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { api, createWorkspace, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let member: Session;
let memberId: string;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;

beforeAll(async () => {
  owner = await signIn(uniqueEmail("perm-owner"));
  wid = await createWorkspace(owner, "Perms Co");
  member = await signIn(uniqueEmail("perm-member"));
  const inv = await api(w("/invites"), { body: { email: member.email, role: "member" }, session: owner });
  await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: member });
  memberId = (await api("/me", { session: member })).json.user.id;
});

describe("member permissions", () => {
  it("everything is on by default, and anyone in the workspace can read the settings", async () => {
    const res = await api(w("/member-permissions"), { session: member });
    expect(res.json).toEqual({ export: true, delete: true, bulk_edit: true, send_email: true, manage_automations: true });
  });

  it("only admins change them; one switch at a time is fine", async () => {
    expect((await api(w("/member-permissions"), { method: "PUT", body: { export: false }, session: member })).status).toBe(403);
    expect((await api(w("/member-permissions"), { method: "PUT", body: { nonsense: false }, session: owner })).status).toBe(422);
    const res = await api(w("/member-permissions"), { method: "PUT", body: { export: false }, session: owner });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ export: false, delete: true });
  });

  it("each switched-off power is refused for members and still works for admins", async () => {
    await api(w("/member-permissions"), {
      method: "PUT",
      body: { export: false, delete: false, bulk_edit: false, send_email: false, manage_automations: false },
      session: owner,
    });
    const co = (await api(w("/companies"), { body: { name: "Guarded Co" }, session: member })).json;
    const person = (await api(w("/people"), { body: { first_name: "Pat", email: "pat@guarded.example" }, session: member })).json;

    const refused = [
      await api(w("/export/companies.csv"), { session: member }),
      await api(w(`/companies/${co.id}`), { method: "DELETE", session: member }),
      await api(w("/bulk/companies"), { body: { action: "delete", ids: [co.id] }, session: member }),
      await api(w("/emails"), { body: { person_id: person.id, subject: "Hi", body: "Hello" }, session: member }),
      await api(w("/email-templates"), { body: { name: "T", subject: "S", body: "B" }, session: member }),
      await api(w("/sequences"), { body: { name: "Seq", steps: [{ delay_days: 0, subject: "Hi", body: "Hello" }] }, session: member }),
    ];
    for (const r of refused) {
      expect(r.status).toBe(403);
      expect(r.json.detail).toMatch(/turned off/);
    }
    // Ordinary editing still works for members.
    expect((await api(w(`/companies/${co.id}`), { method: "PATCH", body: { industry: "Steel" }, session: member })).status).toBe(200);

    // Admins and owners are never restricted.
    expect((await api(w("/export/companies.csv"), { session: owner })).status).toBe(200);
    expect((await api(w("/email-templates"), { body: { name: "T", subject: "S", body: "B" }, session: owner })).status).toBe(201);
    expect((await api(w(`/companies/${co.id}`), { method: "DELETE", session: owner })).status).toBe(204);

    // Switching it back on restores it.
    await api(w("/member-permissions"), { method: "PUT", body: { export: true }, session: owner });
    expect((await api(w("/export/companies.csv"), { session: member })).status).toBe(200);
  });
});

describe("audit log", () => {
  it("is for admins only", async () => {
    expect((await api(w("/audit"), { session: member })).status).toBe(403);
  });

  it("filters to security events, a person, a record type and a period", async () => {
    const security = (await api(w("/audit?security=1"), { session: owner })).json.items as { type: string; actor_id: string }[];
    const types = new Set(security.map((e) => e.type));
    expect(types.has("member_permissions_changed")).toBe(true);
    expect(types.has("csv_exported")).toBe(true);
    expect(types.has("created")).toBe(false);

    const byMember = (await api(w(`/audit?actor_id=${memberId}`), { session: owner })).json.items as { actor_id: string }[];
    expect(byMember.length).toBeGreaterThan(0);
    expect(byMember.every((e) => e.actor_id === memberId)).toBe(true);

    const people = (await api(w("/audit?object_type=people"), { session: owner })).json.items as { object_type: string }[];
    expect(people.length).toBeGreaterThan(0);
    expect(people.every((e) => e.object_type === "people")).toBe(true);

    const future = (await api(w(`/audit?from=${Date.now() + 86_400_000}`), { session: owner })).json.items;
    expect(future).toEqual([]);
    expect((await api(w("/audit?object_type=DROP%20TABLE"), { session: owner })).status).toBe(422);
  });

  it("pages without gaps or repeats", async () => {
    for (let i = 0; i < 105; i++) await api(w("/tasks"), { body: { title: `Audit page ${i}` }, session: owner });
    const first = (await api(w("/audit"), { session: owner })).json;
    expect(first.items).toHaveLength(100);
    expect(first.next_before).toBeTypeOf("number");
    const second = (await api(w(`/audit?before=${first.next_before}`), { session: owner })).json;
    const seqs = [...first.items, ...second.items].map((e: { seq: number }) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((a, b) => b - a));
    expect(Math.max(...second.items.map((e: { seq: number }) => e.seq))).toBeLessThan(Math.min(...first.items.map((e: { seq: number }) => e.seq)));
  });

  it("downloads what the filters match as CSV, safe to open in a spreadsheet, and logs the download", async () => {
    await api(w("/companies"), { body: { name: "=HYPERLINK(\"http://evil.example\")" }, session: owner });
    const res = await api(w("/audit?format=csv&object_type=companies"), { session: owner });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/audit-log\.csv/);
    const lines = String(res.json).replace(/^﻿/, "").trim().split("\r\n");
    expect(lines[0]).toBe("seq,at,type,object_type,object_id,actor_id,data");
    expect(lines.slice(1).every((l) => l.split(",")[3] === "companies")).toBe(true);
    expect(String(res.json)).not.toMatch(/,=HYPERLINK|"=HYPERLINK|\{"name":"=/);
    const after = (await api(w("/audit?security=1"), { session: owner })).json.items[0];
    expect(after).toMatchObject({ type: "csv_exported", object_type: "audit" });
  });
});
