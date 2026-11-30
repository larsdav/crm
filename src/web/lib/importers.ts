/**
 * Converters from other CRMs' export files to this CRM's import rows.
 * Pure functions (no DOM) so they're unit-tested in the Worker test suite.
 */
export type Kind = "companies" | "people" | "deals" | "notes" | "tasks";
export type SourceId = "hubspot" | "pipedrive" | "salesforce";
type Row = Record<string, unknown>;
type Get = (field: string) => string;

export interface FileSlot {
  kind: Kind;
  label: string;
  hint: string;
}
export interface Source {
  id: SourceId;
  name: string;
  howTo: string;
  files: FileSlot[];
}

export const SOURCES: Source[] = [
  {
    id: "hubspot",
    name: "HubSpot",
    howTo: "In HubSpot, open Contacts, Companies and Deals and use Export (all properties, CSV) on each view. Include associations.",
    files: [
      { kind: "companies", label: "Companies", hint: "companies export" },
      { kind: "people", label: "Contacts", hint: "contacts export" },
      { kind: "deals", label: "Deals", hint: "deals export" },
      { kind: "notes", label: "Notes (optional)", hint: "notes export" },
      { kind: "tasks", label: "Tasks (optional)", hint: "tasks export" },
    ],
  },
  {
    id: "pipedrive",
    name: "Pipedrive",
    howTo: "In Pipedrive, go to Settings › Export data and export Organizations, People and Deals as CSV.",
    files: [
      { kind: "companies", label: "Organizations", hint: "organizations.csv" },
      { kind: "people", label: "People", hint: "people.csv" },
      { kind: "deals", label: "Deals", hint: "deals.csv" },
    ],
  },
  {
    id: "salesforce",
    name: "Salesforce",
    howTo: "In Salesforce Setup, run Data Export (Export Now), unzip it, and pick the files below.",
    files: [
      { kind: "companies", label: "Accounts", hint: "Account.csv" },
      { kind: "people", label: "Contacts", hint: "Contact.csv" },
      { kind: "deals", label: "Opportunities", hint: "Opportunity.csv" },
      { kind: "notes", label: "Notes (optional)", hint: "Note.csv" },
      { kind: "tasks", label: "Tasks (optional)", hint: "Task.csv" },
    ],
  },
];

// ------------------------------------------------------------------ value helpers

export function toMinor(v: string): number | null {
  const s = v.replace(/[^\d.,-]/g, "");
  if (!s || !/\d/.test(s)) return null;
  // "1.234,56" (EU) vs "1,234.56" (US): the last separator is the decimal one.
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  const normalized = lastComma > lastDot ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  const n = Number(normalized);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
}

export function toDate(v: string): string | null {
  const s = v.trim();
  if (!s) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
  if (us) return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
}

export function toEpoch(v: string): number | null {
  const s = v.trim();
  if (!s) return null;
  const t = Date.parse(/^\d{4}-\d{2}-\d{2} \d/.test(s) ? s.replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? "" : "Z") : s);
  return Number.isNaN(t) ? null : t;
}

export function toDomain(v: string): string | null {
  const s = v.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0];
  return /^([a-z0-9-]+\.)+[a-z]{2,}$/.test(s) ? s : null;
}

/** First id from a multi-value cell ("123;456" or "123, 456"). */
const firstId = (v: string) => v.split(/[;,]/)[0]?.trim() || null;
const truthy = (v: string) => /^(true|1|yes)$/i.test(v.trim());
const blank = (v: string) => (v.trim() ? v.trim() : null);
/** Map the source's default pipeline to ours instead of creating a duplicate. */
const pipeline = (v: string) => (/^(sales pipeline|default|pipeline|sales)?$/i.test(v.trim()) ? null : v.trim());

function splitName(full: string): [string, string | null] {
  const parts = full.trim().split(/\s+/);
  return [parts[0] ?? "", parts.length > 1 ? parts.slice(1).join(" ") : null];
}

// ------------------------------------------------------------------ column specs

const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");
type Spec = Record<string, string[]>;
type Build = (g: Get) => Row | null;

interface Mapping {
  spec: Spec;
  build: Build;
}

const M: Record<SourceId, Partial<Record<Kind, Mapping>>> = {
  hubspot: {
    companies: {
      spec: { ext: ["Record ID", "Company ID"], name: ["Company name", "Name"], domain: ["Company Domain Name", "Website URL", "Website", "Domain"], industry: ["Industry"], size: ["Number of Employees", "Employees"], description: ["Description", "About Us"] },
      build: (g) => ({ ext_id: blank(g("ext")), name: g("name"), domain: toDomain(g("domain")), industry: blank(g("industry")), size: blank(g("size")), description: blank(g("description")) }),
    },
    people: {
      spec: { ext: ["Record ID", "Contact ID"], first: ["First Name"], last: ["Last Name"], email: ["Email", "Email Address"], phone: ["Phone Number", "Mobile Phone Number", "Phone"], title: ["Job Title"], company_id: ["Associated Company IDs", "Associated Company ID", "Company ID"], company: ["Associated Company", "Company Name", "Company"] },
      build: (g) => ({
        ext_id: blank(g("ext")),
        first_name: g("first") || g("email").split("@")[0],
        last_name: blank(g("last")),
        email: blank(g("email")),
        phone: blank(g("phone")),
        title: blank(g("title")),
        company_ext_id: firstId(g("company_id")),
        company_name: blank(g("company")),
      }),
    },
    deals: {
      spec: { ext: ["Record ID", "Deal ID"], name: ["Deal Name"], amount: ["Amount"], currency: ["Deal currency code", "Currency"], close: ["Close Date"], stage: ["Deal Stage"], pipeline: ["Pipeline"], company_id: ["Associated Company IDs", "Associated Company ID"], contact_id: ["Associated Contact IDs", "Associated Contact ID"] },
      build: (g) => {
        const stage = g("stage");
        const status = /closed\s*won|closedwon/i.test(stage) ? "won" : /closed\s*lost|closedlost/i.test(stage) ? "lost" : "open";
        return {
          ext_id: blank(g("ext")),
          name: g("name"),
          amount_minor: toMinor(g("amount")),
          currency: blank(g("currency")),
          close_date: toDate(g("close")),
          stage: status === "open" ? blank(stage) : null,
          pipeline: pipeline(g("pipeline")),
          status,
          company_ext_id: firstId(g("company_id")),
          person_ext_id: firstId(g("contact_id")),
        };
      },
    },
    notes: {
      spec: { ext: ["Record ID"], body: ["Note body", "Body"], at: ["Activity date", "Create Date", "Created at"], deal: ["Associated Deal IDs"], contact: ["Associated Contact IDs"], company: ["Associated Company IDs"] },
      build: (g) => target(g, { ext_id: blank(g("ext")), body: stripHtml(g("body")), occurred_at: toEpoch(g("at")) }),
    },
    tasks: {
      spec: { ext: ["Record ID"], title: ["Task Title", "Subject", "Title"], notes: ["Notes", "Task notes", "Body"], due: ["Due Date", "Due date"], status: ["Task Status", "Status"], deal: ["Associated Deal IDs"], contact: ["Associated Contact IDs"], company: ["Associated Company IDs"] },
      build: (g) => target(g, { ext_id: blank(g("ext")), title: g("title"), notes: blank(stripHtml(g("notes"))), due_at: toEpoch(g("due")), done: /complete/i.test(g("status")) }),
    },
  },
  pipedrive: {
    companies: {
      spec: { ext: ["Organization - ID", "ID"], name: ["Organization - Name", "Name"], domain: ["Organization - Website", "Website"], industry: ["Organization - Industry", "Industry"], size: ["Organization - Employee count", "Organization - Number of employees", "Employee count"] },
      build: (g) => ({ ext_id: blank(g("ext")), name: g("name"), domain: toDomain(g("domain")), industry: blank(g("industry")), size: blank(g("size")) }),
    },
    people: {
      spec: {
        ext: ["Person - ID", "ID"],
        first: ["Person - First name", "First name"],
        last: ["Person - Last name", "Last name"],
        name: ["Person - Name", "Name"],
        email: ["Person - Email - Work", "Person - Email", "Person - Email - Other", "Person - Email - Home", "Email"],
        phone: ["Person - Phone - Work", "Person - Phone", "Person - Phone - Mobile", "Phone"],
        title: ["Person - Job title", "Job title"],
        company: ["Person - Organization", "Organization"],
      },
      build: (g) => {
        const [f, l] = g("first") ? [g("first"), blank(g("last"))] : splitName(g("name"));
        return { ext_id: blank(g("ext")), first_name: f, last_name: l, email: blank(firstId(g("email")) ?? ""), phone: blank(firstId(g("phone")) ?? ""), title: blank(g("title")), company_name: blank(g("company")) };
      },
    },
    deals: {
      spec: {
        ext: ["Deal - ID", "ID"],
        name: ["Deal - Title", "Title"],
        amount: ["Deal - Value", "Value"],
        currency: ["Deal - Currency", "Currency"],
        close: ["Deal - Expected close date", "Expected close date"],
        won: ["Deal - Won time", "Won time"],
        lost: ["Deal - Lost time", "Lost time"],
        stage: ["Deal - Stage", "Stage"],
        pipeline: ["Deal - Pipeline", "Pipeline"],
        status: ["Deal - Status", "Status"],
        company: ["Deal - Organization", "Organization"],
        person: ["Deal - Contact person", "Contact person"],
      },
      build: (g) => {
        const raw = g("status").toLowerCase();
        if (raw === "deleted") return null;
        const status = raw === "won" ? "won" : raw === "lost" ? "lost" : "open";
        return {
          ext_id: blank(g("ext")),
          name: g("name"),
          amount_minor: toMinor(g("amount")),
          currency: blank(g("currency")),
          close_date: toDate(g("close")),
          closed_at: status === "won" ? toEpoch(g("won")) : status === "lost" ? toEpoch(g("lost")) : null,
          stage: blank(g("stage")),
          pipeline: pipeline(g("pipeline")),
          status,
          company_name: blank(g("company")),
          person_name: blank(g("person")),
        };
      },
    },
  },
  salesforce: {
    companies: {
      spec: { ext: ["Id"], name: ["Name"], domain: ["Website"], industry: ["Industry"], size: ["NumberOfEmployees"], description: ["Description"], deleted: ["IsDeleted"] },
      build: (g) => (truthy(g("deleted")) ? null : { ext_id: blank(g("ext")), name: g("name"), domain: toDomain(g("domain")), industry: blank(g("industry")), size: blank(g("size")), description: blank(g("description")) }),
    },
    people: {
      spec: { ext: ["Id"], first: ["FirstName"], last: ["LastName"], email: ["Email"], phone: ["Phone", "MobilePhone"], title: ["Title"], account: ["AccountId"], deleted: ["IsDeleted"] },
      build: (g) =>
        truthy(g("deleted"))
          ? null
          : { ext_id: blank(g("ext")), first_name: g("first") || g("last"), last_name: g("first") ? blank(g("last")) : null, email: blank(g("email")), phone: blank(g("phone")), title: blank(g("title")), company_ext_id: blank(g("account")) },
    },
    deals: {
      spec: { ext: ["Id"], name: ["Name"], amount: ["Amount"], currency: ["CurrencyIsoCode"], close: ["CloseDate"], stage: ["StageName"], won: ["IsWon"], closed: ["IsClosed"], account: ["AccountId"], contact: ["ContactId"], deleted: ["IsDeleted"] },
      build: (g) => {
        if (truthy(g("deleted"))) return null;
        const status = truthy(g("closed")) ? (truthy(g("won")) ? "won" : "lost") : "open";
        return {
          ext_id: blank(g("ext")),
          name: g("name"),
          amount_minor: toMinor(g("amount")),
          currency: blank(g("currency")),
          close_date: toDate(g("close")),
          closed_at: status === "open" ? null : toEpoch(g("close")),
          stage: blank(g("stage")),
          status,
          company_ext_id: blank(g("account")),
          person_ext_id: blank(g("contact")),
        };
      },
    },
    notes: {
      spec: { ext: ["Id"], parent: ["ParentId"], title: ["Title"], body: ["Body"], at: ["CreatedDate"], deleted: ["IsDeleted"] },
      build: (g) =>
        truthy(g("deleted")) ? null : { ext_id: blank(g("ext")), target_ext_id: blank(g("parent")), subject: blank(g("title")), body: g("body") || g("title"), occurred_at: toEpoch(g("at")) },
    },
    tasks: {
      spec: { ext: ["Id"], subject: ["Subject"], description: ["Description"], due: ["ActivityDate"], status: ["Status"], what: ["WhatId"], who: ["WhoId"], deleted: ["IsDeleted"] },
      build: (g) =>
        truthy(g("deleted"))
          ? null
          : { ext_id: blank(g("ext")), title: g("subject") || "Task", notes: blank(g("description")), due_at: toEpoch(g("due") ? `${toDate(g("due"))}T17:00:00Z` : ""), done: /complete/i.test(g("status")), target_ext_id: blank(g("what")) ?? blank(g("who")) },
    },
  },
};

/** HubSpot notes/tasks: link to the deal if there is one, else the contact, else the company. */
function target(g: Get, row: Row): Row {
  for (const [col, type] of [["deal", "deals"], ["contact", "people"], ["company", "companies"]] as const) {
    const id = firstId(g(col));
    if (id) return { ...row, target_type: type, target_ext_id: id };
  }
  return row;
}

function stripHtml(s: string): string {
  return s.replace(/<br\s*\/?>|<\/p>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").trim();
}

export interface Converted {
  rows: Row[];
  /** Which of our fields were found, and from which column. */
  matched: Record<string, string>;
  missing: string[];
}

/** Convert a parsed CSV (first row = headers) for one source and record type. */
export function convert(source: SourceId, kind: Kind, table: string[][]): Converted {
  const mapping = M[source][kind];
  if (!mapping || table.length === 0) return { rows: [], matched: {}, missing: [] };
  const headers = table[0];
  const index = new Map(headers.map((h, i) => [norm(h), i]));
  const cols: Record<string, number> = {};
  const matched: Record<string, string> = {};
  for (const [field, aliases] of Object.entries(mapping.spec)) {
    for (const a of aliases) {
      const i = index.get(norm(a));
      if (i !== undefined) {
        cols[field] = i;
        matched[field] = headers[i];
        break;
      }
    }
  }
  const missing = Object.keys(mapping.spec).filter((f) => !(f in cols) && !["deleted", "won", "lost", "closed"].includes(f));
  const rows: Row[] = [];
  for (const line of table.slice(1)) {
    const g: Get = (field) => (cols[field] === undefined ? "" : (line[cols[field]] ?? "").trim());
    const row = mapping.build(g);
    if (row) rows.push(row);
  }
  return { rows, matched, missing };
}

export const IMPORT_ORDER: Kind[] = ["companies", "people", "deals", "notes", "tasks"];
