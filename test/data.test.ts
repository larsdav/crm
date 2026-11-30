import { env } from "cloudflare:workers";
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { backupAll } from "../src/worker/index";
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

beforeAll(async () => {
  owner = await signIn(uniqueEmail("owner"));
  wid = await createWorkspace(owner, "Data Co");
  const co = await api(w("/companies"), { body: { name: "Backup Inc", domain: "backup.example" }, session: owner });
  for (let i = 0; i < 5; i++) {
    const p = await api(w("/people"), { body: { first_name: `Person${i}`, email: `p${i}@backup.example`, company_id: co.json.id }, session: owner });
    await api(w("/notes"), { body: { target_type: "people", target_id: p.json.id, body: `Restorable note number ${i}` }, session: owner });
  }
  await api(w("/deals"), { body: { name: "Backed-up deal", amount_minor: 990000, company_id: co.json.id }, session: owner });
  await api(w("/fields"), { body: { object_type: "deals", label: "Region", type: "text" }, session: owner });
  await api(w("/quote-settings"), { method: "PUT", body: { seller: "Data Co Ltd.", default_terms: "Net 15.", paper: "a4" }, session: owner });
  const deals = (await api(w("/deals"), { session: owner })).json.items;
  const quote = (await api(w("/quotes"), { body: { deal_id: deals[0].id, lines: [{ name: "Plan", quantity_milli: 1000, unit_price_minor: 5000 }] }, session: owner })).json;
  await env.WORKSPACE.getByName(wid).setQuotePdf(quote.id, quote.version, `quotes/${wid}/${quote.id}/v${quote.version}.pdf`);
  const obj = await api(w("/objects"), { body: { singular: "Contract", plural: "Contracts" }, session: owner });
  await api(w("/records"), { body: { object_id: obj.json.id, name: "Backup MSA", company_id: co.json.id }, session: owner });
});

describe("export paging", () => {
  it("pages tables in primary-key order without gaps or repeats", async () => {
    const stub = env.WORKSPACE.getByName(wid);
    const seen: string[] = [];
    let after: (string | number | null)[] | null = null;
    do {
      const page = (await stub.exportPage("people", after as never, 2)) as unknown as { rows: { id: string }[]; next: (string | number | null)[] | null };
      seen.push(...page.rows.map((r) => r.id));
      after = page.next;
    } while (after);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect([...seen].sort()).toEqual(seen);
    // Composite keys work too.
    const links = (await stub.exportPage("activity_links", null, 3)) as unknown as { next: unknown[] };
    expect(links.next).toHaveLength(3);
  });
});

describe("exports", () => {
  it("runs in the background and downloads as streamed NDJSON", async () => {
    const start = await api(w("/exports"), { method: "POST", session: owner });
    expect(start.status).toBe(202);
    const job = await waitFor(async () => {
      const l = await api(w("/exports"), { session: owner });
      return l.json.items.find((j: any) => j.id === start.json.id && j.status !== "running");
    });
    expect(job.status).toBe("done");
    expect(job.rows).toBeGreaterThan(10);

    const res = await exports.default.fetch(`${ORIGIN}/api${w(`/exports/${start.json.id}/download`)}`, { headers: { cookie: owner.cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/attachment; filename="crm-export-/);
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0].t).toBe("_meta");
    expect(lines[0].r.format).toBe("crm-export/v2");
    expect(lines.filter((l) => l.t === "people")).toHaveLength(5);
    expect(lines.some((l) => l.t === "deals" && l.r.name === "Backed-up deal")).toBe(true);
    expect(lines.some((l) => l.t === "webhooks")).toBe(false); // secrets never exported
  });

  it("is limited to admins", async () => {
    const memberEmail = uniqueEmail("member");
    const inv = await api(w("/invites"), { body: { email: memberEmail, role: "member" }, session: owner });
    const member = await signIn(memberEmail);
    await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: member });
    expect((await api(w("/exports"), { method: "POST", session: member })).status).toBe(403);
    expect((await api(w("/backups"), { session: member })).status).toBe(403);
  });
});

describe("backups and restore drill", () => {
  it("backs up nightly and restores into a new workspace with identical data", async () => {
    const date = "2026-11-29";
    await backupAll(env, date);
    const backup = await waitFor(async () => {
      const l = await api(w("/backups"), { session: owner });
      return l.json.items.find((j: any) => j.id === `backup-${date}` && j.status !== "running");
    });
    expect(backup.status).toBe("done");
    // Idempotent: a second run the same day doesn't start another backup.
    await backupAll(env, date);
    expect((await api(w("/backups"), { session: owner })).json.items.filter((j: any) => j.id === `backup-${date}`)).toHaveLength(1);

    const restore = await api(w(`/backups/${backup.id}/restore`), { method: "POST", session: owner });
    expect(restore.status).toBe(202);
    const target = restore.json.workspace_id as string;
    const done = await waitFor(async () => {
      const l = await api(`/w/${target}/restore-status`, { session: owner });
      return l.json.items.find((j: any) => j.status !== "running");
    });
    expect(done.status).toBe("done");

    const count = async (ws: string, type: string) => (await api(`/w/${ws}/${type}?limit=200`, { session: owner })).json.items.length;
    for (const type of ["people", "companies", "deals", "records"]) expect(await count(target, type)).toBe(await count(wid, type));
    // Quote settings and numbering come back; restored quotes don't point at the source's PDFs.
    expect((await api(`/w/${target}/quote-settings`, { session: owner })).json).toMatchObject({ seller: "Data Co Ltd.", default_terms: "Net 15.", paper: "a4" });
    const restoredQuotes = (await api(`/w/${target}/quotes`, { session: owner })).json.items;
    expect(restoredQuotes.map((q: any) => q.number)).toEqual([1001]);
    expect((await api(`/w/${target}/quotes/${restoredQuotes[0].id}`, { session: owner })).json.pdf_key).toBeNull();
    const next = await api(`/w/${target}/quotes`, { body: { deal_id: restoredQuotes[0].deal_id }, session: owner });
    expect(next.status).toBe(201);
    expect(next.json.number).toBe(1002);
    // The restored workspace keeps its own identity.
    expect(await env.WORKSPACE.getByName(target).getQuote(next.json.id)).toBeTruthy();
    // Custom objects and their records come back, searchable.
    expect((await api(`/w/${target}/objects`, { session: owner })).json.items.map((o: any) => o.plural)).toEqual(["Contracts"]);
    expect((await api(`/w/${target}/search?q=msa`, { session: owner })).json.items[0].title).toBe("Backup MSA");
    // Pipelines were restored, not re-seeded (no duplicates).
    const pipes = (await api(`/w/${target}/pipelines`, { session: owner })).json.items;
    expect(pipes).toHaveLength(1);
    // Custom fields, timeline and search all work in the restored copy.
    expect((await api(`/w/${target}/fields`, { session: owner })).json.items[0].label).toBe("Region");
    const hits = (await api(`/w/${target}/search?q=restorable`, { session: owner })).json.items;
    expect(hits.length).toBe(5);
    const person = (await api(`/w/${target}/search?q=person3`, { session: owner })).json.items[0];
    const tl = await api(`/w/${target}/people/${person.object_id}/timeline`, { session: owner });
    expect(tl.json.items[0].body).toBe("Restorable note number 3");
    // The restored workspace is separate: changes don't touch the original.
    await api(`/w/${target}/deals/${(await api(`/w/${target}/deals`, { session: owner })).json.items[0].id}`, { method: "DELETE", session: owner });
    expect(await count(wid, "deals")).toBe(1);
  });

  it("only the owner can see backups and restore", async () => {
    expect((await api(w("/backups/backup-2026-11-29/restore"), { method: "POST", session: await signIn(uniqueEmail("x")) })).status).toBe(404);
  });
});
