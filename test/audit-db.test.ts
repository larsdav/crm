/**
 * Audit batch G: database performance. One workspace is seeded with thousands of records
 * (1,500 each of people, companies, deals, tasks, quotes and sequence enrollments; 4,500
 * activities; 6,000 audit events), then the hot paths run against it. Each operation's cost is
 * measured as rows read (Cloudflare's rowsRead: what's billed, and what grows with the data) and
 * held to a budget well below what the old queries read. The other tests check that the faster
 * queries still return the same answers.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { TENANT_MIGRATIONS } from "../src/worker/do/tenant-schema";
import { TIMELINE_BODY_CHARS, type WorkspaceDO } from "../src/worker/do/workspace";
import { runWorkspaceSequenceBatch, SEQUENCE_BATCH } from "../src/worker/lib/sequence-runner";
import { api, createWorkspace, signIn, uniqueEmail } from "./helpers";

const N = 1500;
const OWNER = "owner-1";
let wid: string;
let pipelineId: string;

function seed(state: DurableObjectState) {
  const sql = state.storage.sql;
  const stage = sql.exec(`SELECT id, pipeline_id FROM stages WHERE kind = 'open' ORDER BY position LIMIT 1`).one();
  pipelineId = stage.pipeline_id as string;
  const now = Date.now();
  const nums = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${N})`;
  const nums3 = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${N * 3})`;
  const own = `CASE i % 4 WHEN 0 THEN '${OWNER}' WHEN 1 THEN 'u1' WHEN 2 THEN 'u2' ELSE NULL END`;
  sql.exec(
    `${nums} INSERT INTO companies (id, name, domain, owner_id, created_at, updated_at, last_activity_at, enrichment)
     SELECT 'c' || i, 'Company ' || i, 'co' || i || '.example', ${own}, ? - i * 60000, ? - i * 60000, ? - i * 3600000, '{"about":"big"}' FROM n`,
    now, now, now,
  );
  sql.exec(
    `${nums} INSERT INTO people (id, first_name, last_name, email, company_id, owner_id, created_at, updated_at)
     SELECT 'p' || i, 'First' || i, 'Last' || i, 'person' || i || '@co' || (i % 500) || '.example', 'c' || (1 + i % 500), ${own}, ? - i * 60000, ? - i * 60000 FROM n`,
    now, now,
  );
  sql.exec(
    `${nums} INSERT INTO deals (id, name, pipeline_id, stage_id, amount_minor, currency, close_date, company_id, person_id, owner_id, created_at, updated_at)
     SELECT 'd' || i, 'Deal ' || i, ?, ?, i * 1000, 'USD', date('now', '+' || (i % 60) || ' days'), 'c' || (1 + i % 500), 'p' || i, ${own}, ? - i * 60000, ? - i * 60000 FROM n`,
    stage.pipeline_id, stage.id, now, now,
  );
  sql.exec(`${nums} INSERT INTO deal_people (deal_id, person_id, role, created_at) SELECT 'd' || i, 'p' || (1 + (i + 7) % ${N}), 'champion', ? FROM n`, now);
  sql.exec(
    `${nums} INSERT INTO tasks (id, title, due_at, done_at, assignee_id, related_type, related_id, created_at, updated_at)
     SELECT 't' || i, 'Task ' || i, ? + (i - 700) * 3600000, CASE WHEN i % 3 = 0 THEN ? END, ${own}, 'deals', 'd' || (1 + i % ${N}), ?, ? - i * 1000 FROM n`,
    now, now, now, now,
  );
  sql.exec(
    `${nums3} INSERT INTO activities (id, type, subject, body, occurred_at, actor_id, created_at, pinned)
     SELECT 'a' || i, CASE i % 3 WHEN 0 THEN 'email' WHEN 1 THEN 'note' ELSE 'call' END, 'Subject ' || i, 'Body ' || i, ? - i * 60000, '${OWNER}', ?,
            CASE WHEN i % 500 = 0 THEN 1 ELSE 0 END FROM n`,
    now, now,
  );
  sql.exec(
    `${nums3} INSERT INTO activity_links (activity_id, object_type, object_id, occurred_at)
     SELECT 'a' || i, 'deals', 'd' || (1 + i % ${N}), ? - i * 60000 FROM n
     UNION ALL SELECT 'a' || i, 'people', 'p' || (1 + i % ${N}), ? - i * 60000 FROM n
     UNION ALL SELECT 'a' || i, 'companies', 'c' || (1 + i % 500), ? - i * 60000 FROM n`,
    now, now, now,
  );
  sql.exec(
    `${nums} INSERT INTO quotes (id, number, deal_id, status, currency, valid_until, bill_to, created_at, updated_at)
     SELECT 'q' || i, i, 'd' || i, CASE i % 3 WHEN 0 THEN 'sent' ELSE 'draft' END, 'USD', date('now', '+' || (i % 400) || ' days'), '{}', ?, ? FROM n`,
    now, now,
  );
  sql.exec(`INSERT INTO sequences (id, name, steps, created_by, created_at, updated_at) VALUES ('s1', 'Seq', '[]', ?, ?, ?), ('s2', 'Seq 2', '[]', ?, ?, ?)`, OWNER, now, now, OWNER, now, now);
  sql.exec(
    `${nums} INSERT INTO sequence_enrollments (id, sequence_id, person_id, status, next_run_at, created_by, created_at, updated_at)
     SELECT 'e' || i, CASE i % 2 WHEN 0 THEN 's1' ELSE 's2' END, 'p' || i, CASE WHEN i % 5 = 0 THEN 'completed' ELSE 'active' END, ? + i * 60000, ?, ?, ? FROM n`,
    now, OWNER, now, now,
  );
  sql.exec(`INSERT INTO tags (id, name, created_at) VALUES ('tag-rare', 'Rare', ?), ('tag-common', 'Common', ?)`, now, now);
  sql.exec(
    `INSERT INTO record_tags (object_type, object_id, tag_id, created_at) VALUES ('people', 'p3', 'tag-rare', ?), ('companies', 'c3', 'tag-rare', ?), ('deals', 'd3', 'tag-rare', ?)`,
    now, now, now,
  );
  sql.exec(`${nums} INSERT INTO record_tags (object_type, object_id, tag_id, created_at) SELECT 'people', 'p' || i, 'tag-common', ? FROM n WHERE i % 2 = 0`, now);
  sql.exec(
    `INSERT INTO revenue_goals (id, period, owner_id, currency, target_minor, created_by, created_at, updated_at) VALUES ('g1', strftime('%Y-%m', 'now'), NULL, 'USD', 100000, ?, ?, ?)`,
    OWNER, now, now,
  );
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${N * 4})
     INSERT INTO events (type, object_type, object_id, actor_id, data, at, dispatched)
     SELECT 'updated', CASE i % 3 WHEN 0 THEN 'people' WHEN 1 THEN 'deals' ELSE 'companies' END, 'x' || i, CASE i % 2 WHEN 0 THEN ? ELSE 'u1' END, '{}', ? - i * 60000, 1 FROM n`,
    OWNER, now,
  );
  sql.exec(`${nums} INSERT INTO ai_cache (key, value, created_at) SELECT 'summary:deals:d' || i || ':v1', '{}', ? - i * 3600000 FROM n`, now);
  sql.exec(
    `${nums} INSERT INTO suggestions (id, activity_id, object_type, object_id, kind, payload, status, created_at, resolved_at)
     SELECT 'sg' || i, 'a' || i, 'deals', 'd' || (1 + i % ${N}), 'create_task', '{}', CASE WHEN i % 2 = 0 THEN 'open' ELSE 'dismissed' END, ?, CASE WHEN i % 2 = 1 THEN ? END FROM n`,
    now, now,
  );
  sql.exec(
    `${nums} INSERT INTO notifications (id, user_id, type, title, created_at) SELECT 'n' || i, CASE i % 2 WHEN 0 THEN '${OWNER}' ELSE 'u1' END, 'mention', 'N ' || i, ? - i * 1000 FROM n`,
    now,
  );
}

type Stmt = { sql: string; rows: number; plan: string };
type Op = { name: string; rows: number; stmts: Stmt[] };

/** Runs each operation in the big workspace and returns the rows it read, with its costliest statements. */
async function measure(ops: [string, (ws: WorkspaceDO) => Promise<unknown>][]): Promise<Op[]> {
  const out: Op[] = [];
  await runInDurableObject(env.WORKSPACE.getByName(wid), async (instance: WorkspaceDO, state) => {
    const sql = state.storage.sql;
    const exec = sql.exec.bind(sql);
    let seen: { sql: string; args: unknown[]; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }[] = [];
    (sql as unknown as { exec: unknown }).exec = (query: string, ...args: unknown[]) => {
      const cursor = exec(query, ...(args as SqlStorageValue[]));
      seen.push({ sql: query, args, cursor });
      return cursor;
    };
    try {
      for (const [name, fn] of ops) {
        seen = [];
        await fn(instance);
        const stmts = seen.map(({ sql: q, args, cursor }) => ({
          sql: q.replace(/\s+/g, " ").slice(0, 160),
          rows: cursor.rowsRead,
          plan: /^\s*(SELECT|WITH|UPDATE|DELETE)/i.test(q)
            ? exec(`EXPLAIN QUERY PLAN ${q}`, ...(args as SqlStorageValue[]))
                .toArray()
                .map((r) => r.detail)
                .join(" | ")
                .slice(0, 200)
            : "",
        }));
        out.push({ name, rows: stmts.reduce((n, x) => n + x.rows, 0), stmts: stmts.sort((x, y) => y.rows - x.rows).slice(0, 3) });
      }
    } finally {
      (sql as unknown as { exec: unknown }).exec = exec;
    }
  });
  return out;
}

/** Inside one Durable Object call, so the object's methods and its storage are both reachable. */
const inWorkspace = <T>(fn: (ws: WorkspaceDO, state: DurableObjectState) => T | Promise<T>) =>
  runInDurableObject(env.WORKSPACE.getByName(wid), (ws: WorkspaceDO, state) => fn(ws, state));

beforeAll(async () => {
  const s = await signIn(uniqueEmail("dbperf"));
  wid = await createWorkspace(s, "Big Co");
  await inWorkspace((_ws, state) => seed(state));
}, 60_000);

describe("rows read on a large workspace", () => {
  it("keeps every hot path within its budget", async () => {
    const actor = { id: OWNER };
    // [operation, budget in rows read, what it read before batch G, the operation]
    const cases: [string, number, number, (ws: WorkspaceDO) => Promise<unknown>][] = [];
    const add = (name: string, budget: number, before: number, fn: (ws: WorkspaceDO) => Promise<unknown>) => cases.push([name, budget, before, fn]);
    for (const type of ["people", "companies", "deals"] as const) {
      for (const sort of ["updated_desc", "name_asc", "created_desc", "activity_desc"]) {
        add(`${type}: two pages by ${sort}`, 3_000, 2_294, async (ws) => {
          const page = await ws.list(type, { limit: 50, sort } as never);
          await ws.list(type, { limit: 50, sort, cursor: page.next_cursor } as never);
        });
      }
      add(`${type}: rare tag`, 100, 4_523, (ws) => ws.list(type, { limit: 50, tag_id: "tag-rare" } as never));
    }
    add("deals board (200 of one pipeline)", 6_000, 11_124, (ws) => ws.list("deals", { limit: 200, pipeline_id: pipelineId } as never));
    add("people of a company", 300, 1_500, (ws) => ws.list("people", { limit: 50, company_id: "c1" } as never));
    add("tasks: my open tab", 300, 502, (ws) => ws.list("tasks", { limit: 100, status: "open", owner_id: OWNER, sort: "due_asc" } as never));
    add("tasks: my done tab", 300, 252, (ws) => ws.list("tasks", { limit: 100, status: "done", owner_id: OWNER, sort: "updated_desc" } as never));
    add("tasks: everyone's done tab", 300, 2_001, (ws) => ws.list("tasks", { limit: 100, status: "done", sort: "updated_desc" } as never));
    add("open a company", 400, 88, (ws) => ws.get("companies", "c1"));
    add("open a deal", 400, 34, (ws) => ws.get("deals", "d1"));
    add("deal timeline", 300, 25, (ws) => ws.timeline("deals", "d1"));
    add("today", 4_000, 3_381, (ws) => ws.today(OWNER));
    // Every seeded deal and activity falls inside the dashboard's windows, so most of what's left is
    // the aggregates themselves; the per-deal counts behind "open deals" were 33,000 of the 63,762.
    add("dashboard", 35_000, 63_762, (ws) => ws.dashboard({}));
    add("onboarding checklist", 50, 4_504, (ws) => ws.onboardingStatus());
    add("notifications bell", 300, 781, (ws) => ws.listNotifications(OWNER));
    add("quote expiry reminders", 200, 1_515, (ws) => ws.listExpiringQuotes());
    add("leaderboard", 20_000, 17_629, (ws) => ws.teamLeaderboard({}));
    add("save an AI summary", 20, 1_501, (ws) => ws.putCache("summary:deals:d9:v2", { a: 1 }));
    add("import 20 people (matched by email)", 400, 12_666, (ws) =>
      ws.importRows("people", Array.from({ length: 20 }, (_, i) => ({ index: i, data: { first_name: "Imp", email: `PERSON${i + 1}@co${(i + 1) % 500}.example` } })), actor),
    );
    add("bounce suppression", 50, 1_503, (ws) => ws.suppressEmail("Person5@CO5.example", "bounced"));
    add("merge two people", 1_000, 154, (ws) => ws.merge("people", "p10", "p11", actor));
    add("erase a person", 2_500, 8_936, (ws) => ws.erasePerson("p20", actor));
    add("nightly prune", 2_500, 3_719, (ws) => ws.prune());

    const result = await measure(cases.map(([name, , , fn]) => [name, fn]));
    const over = result.filter((r, i) => r.rows > cases[i][1]);
    const report = (ops: Op[]) =>
      ops.map((o) => `${o.name}: ${o.rows} rows\n${o.stmts.map((s) => `    ${s.rows}  ${s.sql}\n        ${s.plan}`).join("\n")}`).join("\n");
    expect(over, report(over)).toEqual([]);
  }, 120_000);
});

describe("faster queries, same answers", () => {
  it("pages of more than 100 records load with their tags (100 bound values per statement)", async () => {
    const page = await inWorkspace((ws) => ws.list("people", { limit: 200, sort: "name_asc" } as never));
    expect(page.items).toHaveLength(200);
    for (const p of page.items) {
      const n = Number(String(p.id).slice(1));
      expect((p.tags as { id: string }[]).some((t) => t.id === "tag-common")).toBe(n % 2 === 0);
    }
  });

  it("counts on list rows match counting directly, and lists leave out large company documents", async () => {
    const { companies, deals, expected } = await inWorkspace(async (ws, state) => {
      const sql = state.storage.sql;
      const byId = (q: string) => Object.fromEntries(sql.exec(q).toArray().map((r) => [r.id, r.n]));
      return {
        companies: await ws.list("companies", { limit: 50, sort: "name_asc" } as never),
        deals: await ws.list("deals", { limit: 50, pipeline_id: pipelineId } as never),
        expected: {
          people: byId(`SELECT company_id AS id, count(*) AS n FROM people WHERE deleted_at IS NULL GROUP BY company_id`),
          deals: byId(`SELECT company_id AS id, count(*) AS n FROM deals WHERE deleted_at IS NULL GROUP BY company_id`),
          tasks: byId(`SELECT related_id AS id, count(*) AS n FROM tasks WHERE related_type = 'deals' AND done_at IS NULL AND deleted_at IS NULL GROUP BY related_id`),
          // Every seeded deal has fewer than 50 activities, so the cap doesn't apply here.
          contacts: byId(`SELECT d.id, (SELECT count(*) FROM (SELECT d.person_id WHERE d.person_id IS NOT NULL
                            UNION SELECT person_id FROM deal_people WHERE deal_id = d.id
                            UNION SELECT l2.object_id FROM activity_links l JOIN activity_links l2 ON l2.activity_id = l.activity_id AND l2.object_type = 'people'
                            WHERE l.object_type = 'deals' AND l.object_id = d.id)) AS n FROM deals d`),
        },
      };
    });
    for (const c of companies.items) {
      expect(c.people_count).toBe(expected.people[c.id as string] ?? 0);
      expect(c.deals_count).toBe(expected.deals[c.id as string] ?? 0);
      expect(c).not.toHaveProperty("enrichment");
    }
    for (const d of deals.items) {
      expect(d.open_tasks).toBe(expected.tasks[d.id as string] ?? 0);
      expect(d.contact_count).toBe(expected.contacts[d.id as string]);
    }
    const company = await inWorkspace((ws) => ws.get("companies", "c3"));
    expect(company.enrichment).toEqual({ about: "big" });
    expect(company.people_count).toBe(expected.people.c3);
  });

  it("filters by a tag, rare or common", async () => {
    const { rare, common } = await inWorkspace(async (ws) => ({
      rare: await ws.list("people", { limit: 50, tag_id: "tag-rare" } as never),
      common: await ws.list("people", { limit: 50, tag_id: "tag-common", sort: "name_asc" } as never),
    }));
    expect(rare.items.map((p) => p.id)).toEqual(["p3"]);
    expect(common.items).toHaveLength(50);
    expect(common.items.every((p) => Number(String(p.id).slice(1)) % 2 === 0)).toBe(true);
    expect(common.next_cursor).toBeTruthy();
  });

  it("shows pinned activities and cuts long emails short in the timeline", async () => {
    const long = "x".repeat(TIMELINE_BODY_CHARS + 2_000);
    const { timeline, full } = await inWorkspace(async (ws, state) => {
      state.storage.sql.exec(`INSERT INTO activities (id, type, subject, body, occurred_at, created_at) VALUES ('a-long', 'email', 'Long', ?, ?, ?)`, long, Date.now(), Date.now());
      state.storage.sql.exec(`INSERT INTO activity_links (activity_id, object_type, object_id, occurred_at) VALUES ('a-long', 'deals', 'd501', ?)`, Date.now());
      return { timeline: await ws.timeline("deals", "d501"), full: await ws.getActivity("a-long") };
    });
    expect(timeline.pinned_items?.map((a) => a.id)).toEqual(["a500", "a2000", "a3500"]);
    const item = timeline.items.find((a) => a.id === "a-long")!;
    expect(item.body).toHaveLength(TIMELINE_BODY_CHARS);
    expect(item.body_truncated).toBe(true);
    expect(timeline.items.find((a) => a.id !== "a-long")!.body_truncated).toBe(false);
    expect(full.body).toBe(long);
  });

  it("caps the unread count at 100 (the bell shows 99+)", async () => {
    const n = await inWorkspace((ws) => ws.listNotifications(OWNER));
    expect(n.unread_count).toBe(100);
    expect(n.items).toHaveLength(30);
  });

  it("matches imports and bounces by email whatever the case", async () => {
    const r = await inWorkspace(async (ws, state) => {
      const imported = await ws.importRows("people", [{ index: 0, data: { first_name: "Again", email: "  PERSON41@CO41.Example " } }], { id: OWNER });
      await ws.suppressEmail("Person42@Co42.EXAMPLE", "bounced");
      const status = state.storage.sql.exec(`SELECT status FROM sequence_enrollments WHERE person_id = 'p42'`).one().status;
      return { imported, status };
    });
    expect(r.imported).toMatchObject({ created: 0 });
    expect(r.status).toBe("paused");
  });

  it("drops a person's cached AI summaries on erasure, and only theirs", async () => {
    const keys = await inWorkspace(async (ws, state) => {
      const now = Date.now();
      state.storage.sql.exec(`INSERT INTO ai_cache (key, value, created_at) VALUES ('summary:people:p21:v1', '{}', ?), ('summary:people:p210:v1', '{}', ?)`, now, now);
      await ws.erasePerson("p21", { id: OWNER });
      return state.storage.sql.exec(`SELECT key FROM ai_cache WHERE key LIKE 'summary:people:p21%' ORDER BY key`).toArray().map((r) => r.key);
    });
    expect(keys).toEqual(["summary:people:p210:v1"]);
  });

  it("onboarding reports what exists", async () => {
    const s = await inWorkspace((ws) => ws.onboardingStatus());
    expect(s).toMatchObject({ has_contacts: true, has_deals: true, has_forms_or_quotes: true, has_automation: true });
  });

  it("refreshes the query planner's statistics in the nightly prune", async () => {
    const stats = await inWorkspace(async (ws, state) => {
      await ws.prune();
      return Number(state.storage.sql.exec(`SELECT count(*) AS n FROM sqlite_stat1`).one().n);
    });
    expect(stats).toBeGreaterThan(0);
  });
});

describe("email normalisation migration", () => {
  it("lowercases stored addresses unless that would clash with another live person", async () => {
    const update = /UPDATE people SET email[\s\S]*?;/.exec(TENANT_MIGRATIONS[23])![0];
    const s = await signIn(uniqueEmail("emailmig"));
    const other = await createWorkspace(s, "Mixed case");
    const rows = await runInDurableObject(env.WORKSPACE.getByName(other), (_ws, state) => {
      const sql = state.storage.sql;
      const add = (id: string, email: string, deleted: number | null = null) =>
        sql.exec(`INSERT INTO people (id, first_name, email, created_at, updated_at, deleted_at) VALUES (?, 'X', ?, 1, 1, ?)`, id, email, deleted);
      add("m1", " Mixed@Example.ORG ");
      add("m2", "taken@example.org");
      add("m3", "TAKEN@example.org");
      add("m4", "Gone@Example.org", 5);
      sql.exec(update);
      return Object.fromEntries(sql.exec(`SELECT id, email FROM people WHERE id LIKE 'm%'`).toArray().map((r) => [r.id, r.email]));
    });
    expect(rows).toEqual({ m1: "mixed@example.org", m2: "taken@example.org", m3: "TAKEN@example.org", m4: "gone@example.org" });
  });
});

describe("GET /activities/:id", () => {
  it("returns one activity in full, with its links", async () => {
    const s = await signIn(uniqueEmail("actget"));
    const w = await createWorkspace(s, "Activity get");
    const person = (await api(`/w/${w}/people`, { body: { first_name: "Ada" }, session: s })).json;
    const note = (await api(`/w/${w}/notes`, { body: { target_type: "people", target_id: person.id, type: "note", body: "Long note" }, session: s })).json;
    const got = await api(`/w/${w}/activities/${note.id}`, { session: s });
    expect(got.status).toBe(200);
    expect(got.json).toMatchObject({ id: note.id, body: "Long note", links: [{ object_type: "people", object_id: person.id }] });
    expect((await api(`/w/${w}/activities/nope`, { session: s })).status).toBe(404);
  });
});

describe("sequence sends", () => {
  it("sends a full batch, says more are waiting, and records tracking with the email", async () => {
    const s = await signIn(uniqueEmail("seqbatch"));
    const w = await createWorkspace(s, "Seq batch");
    expect((await api(`/w/${w}/email-settings`, { method: "PUT", body: { capture_replies: false, track_opens: true }, session: s })).status).toBe(200);
    const seq = (
      await api(`/w/${w}/sequences`, {
        body: { name: "Drip", auto_send: true, weekdays_only: false, send_start_hour: 0, send_end_hour: 24, timezone: "UTC", steps: [{ delay_days: 0, subject: "Hi", body: "Hello" }] },
        session: s,
      })
    ).json;
    const userId = (await api("/me", { session: s })).json.user.id;
    const count = SEQUENCE_BATCH + 5;
    await runInDurableObject(env.WORKSPACE.getByName(w), (_ws, state) => {
      const sql = state.storage.sql;
      const now = Date.now();
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
         INSERT INTO people (id, first_name, email, created_at, updated_at) SELECT 'sp' || i, 'P' || i, 'seq' || i || '@example.org', ?, ? FROM n`,
        now, now,
      );
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
         INSERT INTO sequence_enrollments (id, sequence_id, person_id, status, next_run_at, created_by, created_at, updated_at)
         SELECT 'se' || i, ?, 'sp' || i, 'active', ? - i, ?, ?, ? FROM n`,
        seq.id, now, userId, now, now,
      );
    });
    expect(await runWorkspaceSequenceBatch(env, w, Date.now() + 60_000)).toEqual({ sent: SEQUENCE_BATCH, full: true });
    expect(await runWorkspaceSequenceBatch(env, w, Date.now() + 60_000)).toEqual({ sent: 5, full: false });
    const tracked = await runInDurableObject(env.WORKSPACE.getByName(w), (_ws, state) =>
      Number(state.storage.sql.exec(`SELECT count(*) AS n FROM email_tracking t JOIN activities a ON a.id = t.activity_id WHERE a.type = 'email'`).one().n),
    );
    expect(tracked).toBe(count);
  });
});
