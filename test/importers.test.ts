import { beforeAll, describe, expect, it } from "vitest";
import { parseCsv } from "../src/web/lib/csv";
import { convert, IMPORT_ORDER, type Kind, type SourceId, toDate, toDomain, toMinor } from "../src/web/lib/importers";
import { api, createWorkspace, type Session, signIn, uniqueEmail } from "./helpers";

let s: Session;
beforeAll(async () => {
  s = await signIn(uniqueEmail("imp"));
});

/** Convert and import files in dependency order, the same way the UI does. */
async function runImport(wid: string, source: SourceId, files: Partial<Record<Kind, string>>) {
  const results: Record<string, { created: number; updated: number; skipped: { index: number; reason: string }[] }> = {};
  for (const kind of IMPORT_ORDER) {
    const csv = files[kind];
    if (!csv) continue;
    const { rows } = convert(source, kind, parseCsv(csv));
    const res = await api(`/w/${wid}/import/crm/${kind}`, { body: { source, rows }, session: s });
    expect(res.status, `${kind}: ${JSON.stringify(res.json)}`).toBe(200);
    results[kind] = res.json;
  }
  return results;
}

describe("value parsing", () => {
  it("handles money, dates and websites from real exports", () => {
    expect(toMinor("$1,234.50")).toBe(123450);
    expect(toMinor("1.234,50 €")).toBe(123450);
    expect(toMinor("")).toBeNull();
    expect(toDate("2026-03-15 10:00")).toBe("2026-03-15");
    expect(toDate("3/5/2026")).toBe("2026-03-05");
    expect(toDomain("https://www.Acme.com/about")).toBe("acme.com");
    expect(toDomain("not a site")).toBeNull();
  });
});

describe("HubSpot", () => {
  const files = {
    companies: `Record ID,Company name,Company Domain Name,Industry,Number of Employees
101,Globex,globex.com,Energy,500
102,Initech,https://www.initech.com,Software,50`,
    people: `Record ID,First Name,Last Name,Email,Phone Number,Job Title,Associated Company IDs
201,Hank,Scorpio,hank@globex.com,+1 555 0100,CEO,101
202,Bill,Lumbergh,bill@initech.com,,VP,102;101`,
    deals: `Record ID,Deal Name,Amount,Close Date,Deal Stage,Pipeline,Associated Company IDs,Associated Contact IDs
301,Globex expansion,"48,000.00",2026-12-20,Contract Sent,Sales Pipeline,101,201
302,Initech renewal,9000,2026-10-01,Closed Won,Sales Pipeline,102,202
303,Initech upsell,1000,2026-09-01,closedlost,Sales Pipeline,102,`,
    notes: `Record ID,Note body,Activity date,Associated Deal IDs,Associated Contact IDs,Associated Company IDs
401,<p>Hank wants a <b>pilot</b> first</p>,2026-11-02 14:00,301,201,101
402,Bill is on holiday,2026-11-03 09:00,,202,`,
    tasks: `Record ID,Task Title,Due Date,Task Status,Associated Deal IDs,Associated Contact IDs
501,Send pilot SOW,2026-12-05,NOT_STARTED,301,`,
  };

  it("imports companies, contacts, deals, notes and tasks with their links", async () => {
    const wid = await createWorkspace(s, "From HubSpot");
    const r = await runImport(wid, "hubspot", files);
    expect(r.companies.created).toBe(2);
    expect(r.people.created).toBe(2);
    expect(r.deals.created).toBe(3);
    expect(r.notes.created).toBe(2);
    expect(r.tasks.created).toBe(1);

    const hank = (await api(`/w/${wid}/search?q=hank`, { session: s })).json.items.find((h: any) => h.object_type === "people");
    const p = (await api(`/w/${wid}/people/${hank.object_id}`, { session: s })).json;
    expect(p).toMatchObject({ title: "CEO", company_name: "Globex", phone: "+1 555 0100" });

    const deals = (await api(`/w/${wid}/deals?limit=50`, { session: s })).json.items;
    const exp = deals.find((d: any) => d.name === "Globex expansion");
    expect(exp).toMatchObject({ amount_minor: 4800000, close_date: "2026-12-20", stage_name: "Contract Sent", company_name: "Globex", person_name: "Hank Scorpio" });
    expect(deals.find((d: any) => d.name === "Initech renewal").stage_kind).toBe("won");
    expect(deals.find((d: any) => d.name === "Initech upsell").stage_kind).toBe("lost");
    // HubSpot's default pipeline maps onto ours; the unknown stage was added before Won/Lost.
    const pipes = (await api(`/w/${wid}/pipelines`, { session: s })).json.items;
    expect(pipes).toHaveLength(1);
    const names = pipes[0].stages.map((x: any) => x.name);
    expect(names.indexOf("Contract Sent")).toBeLessThan(names.indexOf("Won"));

    const tl = (await api(`/w/${wid}/deals/${exp.id}/timeline`, { session: s })).json.items;
    expect(tl.find((a: any) => a.type === "note").body).toBe("Hank wants a pilot first");
    expect((await api(`/w/${wid}/deals/${exp.id}`, { session: s })).json.related.tasks[0].title).toBe("Send pilot SOW");
  });

  it("re-running the same import updates instead of duplicating", async () => {
    const wid = await createWorkspace(s, "HubSpot twice");
    await runImport(wid, "hubspot", files);
    const again = await runImport(wid, "hubspot", files);
    expect(again.companies).toMatchObject({ created: 0, updated: 2 });
    expect(again.people).toMatchObject({ created: 0, updated: 2 });
    expect(again.deals).toMatchObject({ created: 0, updated: 3 });
    expect(again.notes.created).toBe(0);
    expect((await api(`/w/${wid}/people`, { session: s })).json.items).toHaveLength(2);
  });
});

describe("Pipedrive", () => {
  it("links by organization and contact names and honours won/lost/deleted", async () => {
    const wid = await createWorkspace(s, "From Pipedrive");
    const r = await runImport(wid, "pipedrive", {
      companies: `Organization - ID,Organization - Name,Organization - Website
7,Umbrella Corp,umbrella.example`,
      people: `Person - ID,Person - Name,Person - Email - Work,Person - Phone - Work,Person - Organization
11,Alice Abernathy,"alice@umbrella.example, alice2@umbrella.example",555-1000,Umbrella Corp`,
      deals: `Deal - ID,Deal - Title,Deal - Value,Deal - Currency,Deal - Stage,Deal - Pipeline,Deal - Status,Deal - Expected close date,Deal - Organization,Deal - Contact person,Deal - Won time
21,Umbrella vaccines,"25000",EUR,Proposal Made,Pipeline,open,2027-01-15,Umbrella Corp,Alice Abernathy,
22,Umbrella security,5000,EUR,Negotiations Started,Pipeline,won,,Umbrella Corp,Alice Abernathy,2026-10-10 12:00:00
23,Old junk,1,EUR,Lead In,Pipeline,deleted,,,,`,
    });
    expect(r.deals.created).toBe(2);
    const deals = (await api(`/w/${wid}/deals`, { session: s })).json.items;
    const v = deals.find((d: any) => d.name === "Umbrella vaccines");
    expect(v).toMatchObject({ currency: "EUR", amount_minor: 2500000, company_name: "Umbrella Corp", person_name: "Alice Abernathy", stage_name: "Proposal Made" });
    const won = deals.find((d: any) => d.name === "Umbrella security");
    expect(won.stage_kind).toBe("won");
    expect(new Date(won.closed_at).toISOString().slice(0, 10)).toBe("2026-10-10");
    const alice = (await api(`/w/${wid}/search?q=alice`, { session: s })).json.items.find((h: any) => h.object_type === "people");
    expect((await api(`/w/${wid}/people/${alice.object_id}`, { session: s })).json.email).toBe("alice@umbrella.example");
  });
});

describe("Salesforce Data Export", () => {
  it("resolves AccountId/ParentId/WhatId references and skips deleted rows", async () => {
    const wid = await createWorkspace(s, "From Salesforce");
    const r = await runImport(wid, "salesforce", {
      companies: `Id,IsDeleted,Name,Website,Industry,NumberOfEmployees
001A000001,false,Stark Industries,https://stark.example,Defense,10000
001A000002,true,Deleted Co,,,`,
      people: `Id,IsDeleted,AccountId,FirstName,LastName,Email,Phone,Title
003A000001,false,001A000001,Pepper,Potts,pepper@stark.example,555-2000,CEO`,
      deals: `Id,IsDeleted,AccountId,Name,StageName,Amount,CloseDate,IsClosed,IsWon,CurrencyIsoCode
006A000001,false,001A000001,Stark Q1,Value Proposition,120000.00,2027-02-28,false,false,USD
006A000002,false,001A000001,Stark pilot,Closed Won,15000,2026-09-30,true,true,USD`,
      notes: `Id,IsDeleted,ParentId,Title,Body,CreatedDate
002A000001,false,006A000001,Kickoff,Discussed the arc reactor rollout,2026-11-01T10:00:00.000Z
002A000002,false,003A000001,Call,Pepper prefers email,2026-11-02T10:00:00.000Z
002A000003,false,999NOTFOUND,Orphan,No parent,2026-11-02T10:00:00.000Z`,
      tasks: `Id,IsDeleted,Subject,Description,ActivityDate,Status,WhatId,WhoId
00TA000001,false,Send contract,,2026-12-01,Not Started,006A000001,003A000001
00TA000002,false,Old call,,2026-10-01,Completed,,003A000001`,
    });
    expect(r.companies.created).toBe(1);
    expect(r.notes.created).toBe(2);
    expect(r.notes.skipped).toEqual([{ index: 2, reason: "Linked record wasn't imported" }]);
    const deals = (await api(`/w/${wid}/deals`, { session: s })).json.items;
    const q1 = deals.find((d: any) => d.name === "Stark Q1");
    expect(q1).toMatchObject({ company_name: "Stark Industries", stage_name: "Value Proposition", amount_minor: 12000000 });
    expect(deals.find((d: any) => d.name === "Stark pilot").stage_kind).toBe("won");
    const tl = (await api(`/w/${wid}/deals/${q1.id}/timeline`, { session: s })).json.items;
    expect(tl[0]).toMatchObject({ subject: "Kickoff", body: "Discussed the arc reactor rollout" });
    const q1full = (await api(`/w/${wid}/deals/${q1.id}`, { session: s })).json;
    expect(q1full.related.tasks[0].title).toBe("Send contract");
    const pepper = (await api(`/w/${wid}/search?q=pepper`, { session: s })).json.items.find((h: any) => h.object_type === "people");
    const tasks = (await api(`/w/${wid}/people/${pepper.object_id}`, { session: s })).json.related.tasks;
    expect(tasks[0]).toMatchObject({ title: "Old call" });
    expect(tasks[0].done_at).toBeTypeOf("number");
  });

  it("reports which columns were recognised", () => {
    const c = convert("salesforce", "people", parseCsv("Id,FirstName,Email\n1,A,a@x.example"));
    expect(c.matched).toMatchObject({ ext: "Id", first: "FirstName", email: "Email" });
    expect(c.missing).toContain("account");
  });
});
