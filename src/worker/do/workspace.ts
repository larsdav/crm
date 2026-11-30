/**
 * WorkspaceDO: the system of record for one workspace (tenant).
 *
 * - Each workspace gets its own SQLite database (hard tenant isolation).
 * - All writes are serialized through this object, so dedupe checks and
 *   version checks are race-free.
 * - Browsers connect over hibernating WebSockets and receive change events.
 *
 * Authorization happens in the Worker before any method here is called; this
 * object is only reachable through the Worker's binding.
 */
import { DurableObject } from "cloudflare:workers";
import type { ChangeEvent, FieldDefInput, ListQuery, ObjectType, Page } from "../../shared/schema";
import { AppError } from "../lib/errors";
import { DAY, ulid } from "../lib/util";
import { TENANT_MIGRATIONS } from "./tenant-schema";

type Row = Record<string, SqlStorageValue>;
type Values = Record<string, unknown>;
export interface Actor {
  id: string;
}

/** Columns a client may write, per object type. Anything else is ignored. */
const WRITABLE: Record<ObjectType, readonly string[]> = {
  people: ["first_name", "last_name", "email", "phone", "title", "company_id", "owner_id", "linkedin_url"],
  companies: ["name", "domain", "industry", "size", "description", "owner_id"],
  deals: ["name", "pipeline_id", "stage_id", "amount_minor", "currency", "close_date", "company_id", "person_id", "owner_id"],
  tasks: ["title", "notes", "due_at", "assignee_id", "related_type", "related_id"],
};
const HAS_CUSTOM: Record<ObjectType, boolean> = { people: true, companies: true, deals: true, tasks: false };

/** SQL expressions used for sorting, keyed by sort option. Fixed strings only. */
const NAME_EXPR: Record<ObjectType, string> = {
  people: "lower(t.first_name || ' ' || coalesce(t.last_name, ''))",
  companies: "lower(t.name)",
  deals: "lower(t.name)",
  tasks: "lower(t.title)",
};
const SORTS = {
  updated_desc: { expr: () => "t.updated_at", dir: "DESC" },
  created_desc: { expr: () => "t.created_at", dir: "DESC" },
  name_asc: { expr: (t: ObjectType) => NAME_EXPR[t], dir: "ASC" },
  close_date_asc: { expr: () => "coalesce(t.close_date, '9999-12-31')", dir: "ASC" },
  due_asc: { expr: () => "coalesce(t.due_at, 9007199254740991)", dir: "ASC" },
} as const;

const SELECT: Record<ObjectType, string> = {
  people: `SELECT t.*, c.name AS company_name FROM people t LEFT JOIN companies c ON c.id = t.company_id`,
  companies: `SELECT t.*, (SELECT count(*) FROM people p WHERE p.company_id = t.id AND p.deleted_at IS NULL) AS people_count,
              (SELECT count(*) FROM deals d WHERE d.company_id = t.id AND d.deleted_at IS NULL) AS deals_count FROM companies t`,
  deals: `SELECT t.*, s.name AS stage_name, s.kind AS stage_kind, s.probability AS stage_probability,
          c.name AS company_name, p.first_name || coalesce(' ' || p.last_name, '') AS person_name
          FROM deals t JOIN stages s ON s.id = t.stage_id
          LEFT JOIN companies c ON c.id = t.company_id LEFT JOIN people p ON p.id = t.person_id`,
  tasks: `SELECT t.* FROM tasks t`,
};

const FREEMAIL = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com", "pm.me", "gmx.com", "yandex.com",
  "mail.com", "fastmail.com", "hey.com", "zoho.com",
]);

export interface EmailAddress {
  email: string;
  name?: string | null;
}
export interface InboundEmail {
  message_id: string;
  subject: string;
  text: string;
  from: EmailAddress;
  to: EmailAddress[];
  cc: EmailAddress[];
  /** Original participants recovered from a forwarded message body. */
  forwarded: EmailAddress[];
  occurred_at: number;
  raw_key: string | null;
  member_emails: string[];
  ignore_addresses: string[];
}

export class WorkspaceDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Cheap keep-alive that never wakes the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  // ---------------------------------------------------------------- setup

  private migrate() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS _migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)`);
    const current = (this.sql.exec(`SELECT coalesce(max(version), 0) AS v FROM _migrations`).one().v as number) ?? 0;
    for (let v = current; v < TENANT_MIGRATIONS.length; v++) {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(TENANT_MIGRATIONS[v]);
        this.sql.exec(`INSERT INTO _migrations (version, applied_at) VALUES (?, ?)`, v + 1, Date.now());
      });
    }
  }

  /** Idempotent workspace bootstrap: records the id and seeds a default pipeline. */
  async init(workspaceId: string): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`INSERT OR IGNORE INTO meta (key, value) VALUES ('workspace_id', ?)`, workspaceId);
      const has = this.sql.exec(`SELECT 1 FROM pipelines LIMIT 1`).toArray().length > 0;
      if (!has) {
        this.insertPipeline("Sales", [
          { name: "Lead", probability: 10, kind: "open" },
          { name: "Qualified", probability: 25, kind: "open" },
          { name: "Proposal", probability: 50, kind: "open" },
          { name: "Negotiation", probability: 75, kind: "open" },
          { name: "Won", probability: 100, kind: "won" },
          { name: "Lost", probability: 0, kind: "lost" },
        ]);
      }
    });
  }

  // ---------------------------------------------------------------- reads

  async list(type: ObjectType, q: ListQuery): Promise<Page<Values>> {
    const where: string[] = ["t.deleted_at IS NULL"];
    const args: SqlStorageValue[] = [];

    if (q.q) {
      const match = ftsQuery(q.q);
      if (match) {
        where.push(`t.id IN (SELECT k.object_id FROM search JOIN search_keys k ON k.rowid = search.rowid
                    WHERE search MATCH ? AND k.object_type = ?)`);
        args.push(match, type);
      }
    }
    if (q.owner_id) {
      where.push(type === "tasks" ? "t.assignee_id = ?" : "t.owner_id = ?");
      args.push(q.owner_id);
    }
    if (q.company_id && (type === "people" || type === "deals")) {
      where.push("t.company_id = ?");
      args.push(q.company_id);
    }
    if (type === "deals") {
      if (q.pipeline_id) where.push("t.pipeline_id = ?"), args.push(q.pipeline_id);
      if (q.stage_id) where.push("t.stage_id = ?"), args.push(q.stage_id);
      if (q.status === "open") where.push("s.kind = 'open'");
    }
    if (type === "tasks") {
      if (q.status === "open" || !q.status) where.push("t.done_at IS NULL");
      if (q.status === "done") where.push("t.done_at IS NOT NULL");
    }

    const sortKey = q.sort ?? (type === "tasks" ? "due_asc" : "updated_desc");
    const sort = SORTS[sortKey];
    const expr = sort.expr(type);
    const cmp = sort.dir === "DESC" ? "<" : ">";
    if (q.cursor) {
      const [value, id] = decodeCursor(q.cursor);
      where.push(`(${expr} ${cmp} ? OR (${expr} = ? AND t.id ${cmp} ?))`);
      args.push(value, value, id);
    }

    const rows = this.sql
      .exec(
        `SELECT * FROM (${SELECT[type]} WHERE ${where.join(" AND ")}
         ORDER BY ${expr} ${sort.dir}, t.id ${sort.dir} LIMIT ?)`,
        ...args,
        q.limit + 1,
      )
      .toArray();
    // Sort value for the cursor, computed the same way in a second cheap pass.
    const items = rows.slice(0, q.limit).map(parseRow);
    let next_cursor: string | null = null;
    if (rows.length > q.limit) {
      const last = items[items.length - 1];
      const v = this.sql.exec(`SELECT ${expr} AS v FROM ${type} t WHERE t.id = ?`, last.id).one().v;
      next_cursor = encodeCursor([v, last.id as string]);
    }
    return { items, next_cursor };
  }

  async get(type: ObjectType, id: string): Promise<Values & { related: Values }> {
    const row = this.sql.exec(`${SELECT[type]} WHERE t.id = ?`, id).toArray()[0];
    if (!row) throw new AppError("not_found", "Record not found");
    const record = parseRow(row);
    const related: Values = {};
    if (type === "people") {
      related.deals = this.rows(`${SELECT.deals} WHERE t.person_id = ? AND t.deleted_at IS NULL ORDER BY t.updated_at DESC LIMIT 50`, id);
    }
    if (type === "companies") {
      related.people = this.rows(`${SELECT.people} WHERE t.company_id = ? AND t.deleted_at IS NULL ORDER BY t.updated_at DESC LIMIT 100`, id);
      related.deals = this.rows(`${SELECT.deals} WHERE t.company_id = ? AND t.deleted_at IS NULL ORDER BY t.updated_at DESC LIMIT 50`, id);
    }
    if (type !== "tasks") {
      related.tasks = this.rows(
        `SELECT * FROM tasks WHERE related_type = ? AND related_id = ? AND deleted_at IS NULL ORDER BY done_at IS NOT NULL, due_at`,
        type,
        id,
      );
    }
    return { ...record, related };
  }

  async timeline(type: ObjectType, id: string, cursor?: string, limit = 50): Promise<Page<Values>> {
    const args: SqlStorageValue[] = [type, id];
    let extra = "";
    if (cursor) {
      const [at, aid] = decodeCursor(cursor);
      extra = "AND (l.occurred_at < ? OR (l.occurred_at = ? AND l.activity_id < ?))";
      args.push(at, at, aid);
    }
    const rows = this.sql
      .exec(
        `SELECT a.* FROM activity_links l JOIN activities a ON a.id = l.activity_id
         WHERE l.object_type = ? AND l.object_id = ? AND a.deleted_at IS NULL ${extra}
         ORDER BY l.occurred_at DESC, l.activity_id DESC LIMIT ?`,
        ...args,
        limit + 1,
      )
      .toArray()
      .map(parseRow);
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return {
      items,
      next_cursor: rows.length > limit && last ? encodeCursor([last.occurred_at as number, last.id as string]) : null,
    };
  }

  async search(text: string, limit = 20): Promise<Row[]> {
    const match = ftsQuery(text);
    if (!match) return [];
    return this.sql
      .exec(
        `SELECT k.object_type, k.object_id, search.title, snippet(search, 1, '', '', '…', 12) AS snippet,
           -- Where to open the hit: notes/emails and tasks open the record they belong to.
           CASE k.object_type
             WHEN 'activities' THEN (SELECT l.object_type || ':' || l.object_id FROM activity_links l WHERE l.activity_id = k.object_id
                                     ORDER BY CASE l.object_type WHEN 'deals' THEN 0 WHEN 'people' THEN 1 ELSE 2 END LIMIT 1)
             WHEN 'tasks' THEN (SELECT t.related_type || ':' || t.related_id FROM tasks t WHERE t.id = k.object_id AND t.related_id IS NOT NULL)
             ELSE k.object_type || ':' || k.object_id
           END AS target
         FROM search JOIN search_keys k ON k.rowid = search.rowid
         WHERE search MATCH ? ORDER BY bm25(search, 5.0, 1.0) LIMIT ?`,
        match,
        limit,
      )
      .toArray();
  }

  /** The rep's "Today" view: what to do now and what is slipping. */
  async today(userId: string, now = Date.now()): Promise<Values> {
    const endOfDay = now + DAY;
    const today = new Date(now).toISOString().slice(0, 10);
    const in14 = new Date(now + 14 * DAY).toISOString().slice(0, 10);
    return {
      overdue: this.rows(
        `SELECT * FROM tasks WHERE deleted_at IS NULL AND done_at IS NULL AND (assignee_id = ? OR assignee_id IS NULL)
         AND due_at < ? ORDER BY due_at LIMIT 100`,
        userId,
        now - (now % DAY),
      ),
      due_today: this.rows(
        `SELECT * FROM tasks WHERE deleted_at IS NULL AND done_at IS NULL AND (assignee_id = ? OR assignee_id IS NULL)
         AND due_at >= ? AND due_at < ? ORDER BY due_at LIMIT 100`,
        userId,
        now - (now % DAY),
        endOfDay - (now % DAY),
      ),
      closing_soon: this.rows(
        `${SELECT.deals} WHERE t.deleted_at IS NULL AND s.kind = 'open' AND (t.owner_id = ? OR t.owner_id IS NULL)
         AND t.close_date IS NOT NULL AND t.close_date <= ? ORDER BY t.close_date LIMIT 50`,
        userId,
        in14,
      ),
      gone_quiet: this.rows(
        `${SELECT.deals} WHERE t.deleted_at IS NULL AND s.kind = 'open' AND (t.owner_id = ? OR t.owner_id IS NULL)
         AND coalesce(t.last_activity_at, t.created_at) < ? ORDER BY coalesce(t.last_activity_at, t.created_at) LIMIT 50`,
        userId,
        now - 14 * DAY,
      ),
      today,
    };
  }

  async pipelines(): Promise<Values[]> {
    const pipelines = this.rows(`SELECT * FROM pipelines ORDER BY position`);
    const stages = this.rows(`SELECT * FROM stages ORDER BY position`);
    return pipelines.map((p) => ({ ...p, stages: stages.filter((s) => s.pipeline_id === p.id) }));
  }

  async fieldDefs(objectType?: string): Promise<Values[]> {
    const rows = objectType
      ? this.rows(`SELECT * FROM field_defs WHERE object_type = ? ORDER BY position`, objectType)
      : this.rows(`SELECT * FROM field_defs ORDER BY object_type, position`);
    return rows;
  }

  async auditLog(limit = 100, before?: number): Promise<Values[]> {
    return this.sql
      .exec(
        `SELECT * FROM events ${before ? "WHERE seq < ?" : ""} ORDER BY seq DESC LIMIT ?`,
        ...(before ? [before, limit] : [limit]),
      )
      .toArray()
      .map(parseRow);
  }

  /** Full export of workspace data, relationships included. */
  async exportAll(): Promise<Values> {
    const tables = ["companies", "people", "pipelines", "stages", "deals", "tasks", "activities", "activity_links", "field_defs"];
    const out: Values = { format: "crm-export/v1", exported_at: new Date().toISOString() };
    for (const t of tables) out[t] = this.rows(`SELECT * FROM ${t}`);
    return out;
  }

  // ---------------------------------------------------------------- writes

  async create(type: ObjectType, input: Values, actor: Actor): Promise<Values> {
    const id = this.ctx.storage.transactionSync(() => this.insertRecord(type, input, actor));
    this.broadcast({ type: "change", object_type: type, id, op: "create", actor_id: actor.id });
    return this.get(type, id);
  }

  async update(type: ObjectType, id: string, patch: Values, actor: Actor, expectedVersion?: number): Promise<Values> {
    this.ctx.storage.transactionSync(() => {
      const current = this.sql.exec(`SELECT * FROM ${type} WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0];
      if (!current) throw new AppError("not_found", "Record not found");
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new AppError("conflict", "This record was changed by someone else. Reload to see the latest version.");
      }
      const values = this.prepareValues(type, patch, current);
      const sets: string[] = [];
      const args: SqlStorageValue[] = [];
      for (const [k, v] of Object.entries(values)) {
        sets.push(`${k} = ?`);
        args.push(v as SqlStorageValue);
      }
      if (sets.length === 0) return;
      const now = Date.now();
      this.sql.exec(
        `UPDATE ${type} SET ${sets.join(", ")}, updated_at = ?, version = version + 1 WHERE id = ?`,
        ...args,
        now,
        id,
      );
      const changed = Object.fromEntries(Object.keys(values).map((k) => [k, { from: current[k], to: values[k] }]));
      this.event("updated", type, id, actor.id, changed);
      if (type === "deals" && values.stage_id && values.stage_id !== current.stage_id) {
        this.onStageChange(id, current.stage_id as string, values.stage_id as string, actor.id, now);
      }
      this.index(type, id);
    });
    this.broadcast({ type: "change", object_type: type, id, op: "update", actor_id: actor.id });
    return this.get(type, id);
  }

  async remove(type: ObjectType, id: string, actor: Actor): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      const res = this.sql.exec(
        `UPDATE ${type} SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ? AND deleted_at IS NULL`,
        Date.now(),
        Date.now(),
        id,
      );
      if (res.rowsWritten === 0) throw new AppError("not_found", "Record not found");
      this.event("deleted", type, id, actor.id);
      this.unindex(type, id);
    });
    this.broadcast({ type: "change", object_type: type, id, op: "delete", actor_id: actor.id });
  }

  async restore(type: ObjectType, id: string, actor: Actor): Promise<Values> {
    this.ctx.storage.transactionSync(() => {
      const row = this.sql.exec(`SELECT * FROM ${type} WHERE id = ? AND deleted_at IS NOT NULL`, id).toArray()[0];
      if (!row) throw new AppError("not_found", "Nothing to restore");
      this.assertUnique(type, row, id);
      this.sql.exec(`UPDATE ${type} SET deleted_at = NULL, updated_at = ?, version = version + 1 WHERE id = ?`, Date.now(), id);
      this.event("restored", type, id, actor.id);
      this.index(type, id);
    });
    this.broadcast({ type: "change", object_type: type, id, op: "restore", actor_id: actor.id });
    return this.get(type, id);
  }

  async addNote(
    input: { target_type: "people" | "companies" | "deals"; target_id: string; body: string; type: "note" | "call" | "meeting" },
    actor: Actor,
  ): Promise<Values> {
    const id = this.ctx.storage.transactionSync(() => {
      const target = this.sql
        .exec(`SELECT * FROM ${input.target_type} WHERE id = ? AND deleted_at IS NULL`, input.target_id)
        .toArray()[0];
      if (!target) throw new AppError("not_found", "Record not found");
      const links: [string, string][] = [[input.target_type, input.target_id]];
      // Roll notes up to the account so the company timeline is complete.
      if (input.target_type !== "companies" && target.company_id) links.push(["companies", target.company_id as string]);
      return this.insertActivity({ type: input.type, body: input.body, actor_id: actor.id }, links);
    });
    this.broadcast({ type: "change", object_type: "activities", id, op: "create", actor_id: actor.id });
    return parseRow(this.sql.exec(`SELECT * FROM activities WHERE id = ?`, id).one());
  }

  async deleteActivity(id: string, actor: Actor): Promise<void> {
    const res = this.sql.exec(`UPDATE activities SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL AND type <> 'system'`, Date.now(), id);
    if (res.rowsWritten === 0) throw new AppError("not_found", "Activity not found");
    this.event("deleted", "activities", id, actor.id);
    this.unindex("activities", id);
    this.broadcast({ type: "change", object_type: "activities", id, op: "delete", actor_id: actor.id });
  }

  /**
   * Log an email that a member forwarded or BCC'd to the workspace address.
   * Matches participants to people (creating them, and their companies, if new)
   * and links the email to people, companies and their open deals.
   */
  async logEmail(mail: InboundEmail, actor: Actor): Promise<{ activity_id: string; created_people: number; duplicate: boolean }> {
    const existing = this.sql
      .exec(`SELECT id FROM activities WHERE source = 'email' AND external_id = ?`, mail.message_id)
      .toArray()[0];
    if (existing) return { activity_id: existing.id as string, created_people: 0, duplicate: true };

    const members = new Set(mail.member_emails.map((e) => e.toLowerCase()));
    const ignore = new Set([...members, ...mail.ignore_addresses.map((e) => e.toLowerCase())]);
    const fromMember = members.has(mail.from.email.toLowerCase());

    // For a forward, the real conversation is in the forwarded headers.
    const candidates = mail.forwarded.length > 0 ? mail.forwarded : [mail.from, ...mail.to, ...mail.cc];
    const participants = new Map<string, EmailAddress>();
    for (const a of candidates) {
      const email = a.email.trim().toLowerCase();
      if (!email || ignore.has(email) || participants.has(email)) continue;
      participants.set(email, { email, name: a.name });
    }

    let created = 0;
    const activityId = this.ctx.storage.transactionSync(() => {
      const links = new Map<string, [string, string]>();
      for (const p of participants.values()) {
        let person = this.sql.exec(`SELECT id, company_id FROM people WHERE email = ? AND deleted_at IS NULL`, p.email).toArray()[0];
        if (!person) {
          const companyId = this.findOrCreateCompanyForEmail(p.email, actor);
          const [first, last] = splitName(p.name, p.email);
          const pid = this.insertRecord("people", { first_name: first, last_name: last, email: p.email, company_id: companyId }, actor);
          created++;
          person = { id: pid, company_id: companyId };
        }
        links.set(`people:${person.id}`, ["people", person.id as string]);
        if (person.company_id) links.set(`companies:${person.company_id}`, ["companies", person.company_id as string]);
        for (const d of this.sql
          .exec(
            `SELECT d.id FROM deals d JOIN stages s ON s.id = d.stage_id
             WHERE d.person_id = ? AND d.deleted_at IS NULL AND s.kind = 'open'`,
            person.id,
          )
          .toArray()) {
          links.set(`deals:${d.id}`, ["deals", d.id as string]);
        }
      }
      // If the account has exactly one open deal, the email belongs to it.
      for (const [key, [, cid]] of [...links]) {
        if (!key.startsWith("companies:")) continue;
        const open = this.sql
          .exec(
            `SELECT d.id FROM deals d JOIN stages s ON s.id = d.stage_id
             WHERE d.company_id = ? AND d.deleted_at IS NULL AND s.kind = 'open' LIMIT 2`,
            cid,
          )
          .toArray();
        if (open.length === 1) links.set(`deals:${open[0].id}`, ["deals", open[0].id as string]);
      }

      return this.insertActivity(
        {
          type: "email",
          subject: mail.subject.slice(0, 500),
          body: mail.text.slice(0, 50_000),
          direction: fromMember && mail.forwarded.length === 0 ? "outbound" : "inbound",
          occurred_at: mail.occurred_at,
          actor_id: actor.id,
          source: "email",
          external_id: mail.message_id,
          metadata: {
            from: mail.from,
            to: mail.to,
            cc: mail.cc,
            forwarded: mail.forwarded,
            raw_key: mail.raw_key,
          },
        },
        [...links.values()],
      );
    });
    this.broadcast({ type: "change", object_type: "activities", id: activityId, op: "create", actor_id: actor.id });
    if (created > 0) this.broadcast({ type: "change", object_type: "people", id: null, op: "create", actor_id: actor.id });
    return { activity_id: activityId, created_people: created, duplicate: false };
  }

  /** Bulk import with dedupe. Duplicates (same email/domain) are skipped and reported. */
  async importRows(
    type: "people" | "companies",
    rows: { index: number; data: Values; company_name?: string | null }[],
    actor: Actor,
  ): Promise<{ created: number; skipped: { index: number; reason: string }[] }> {
    const skipped: { index: number; reason: string }[] = [];
    let created = 0;
    this.ctx.storage.transactionSync(() => {
      for (const row of rows) {
        try {
          const data = { ...row.data };
          if (type === "people" && row.company_name && !data.company_id) {
            data.company_id = this.findOrCreateCompanyByName(row.company_name, actor);
          }
          this.insertRecord(type, data, actor);
          created++;
        } catch (err) {
          skipped.push({ index: row.index, reason: err instanceof AppError ? err.detail : "Invalid row" });
        }
      }
    });
    if (created > 0) this.broadcast({ type: "change", object_type: type, id: null, op: "create", actor_id: actor.id });
    return { created, skipped };
  }

  async createPipeline(name: string, stages: { name: string; probability: number; kind: string }[], actor: Actor) {
    const id = this.ctx.storage.transactionSync(() => this.insertPipeline(name, stages));
    this.event("created", "pipelines", id, actor.id);
    this.broadcast({ type: "change", object_type: "pipelines", id, op: "create", actor_id: actor.id });
    return id;
  }

  async createFieldDef(input: FieldDefInput, actor: Actor): Promise<Values> {
    const base = slugify(input.label) || "field";
    let key = base;
    for (let i = 2; this.sql.exec(`SELECT 1 FROM field_defs WHERE object_type = ? AND key = ?`, input.object_type, key).toArray().length; i++) {
      key = `${base}_${i}`;
    }
    if (input.type === "select" && !input.options?.length) throw new AppError("validation", "Select fields need at least one option");
    const id = ulid();
    const position = this.sql.exec(`SELECT count(*) AS n FROM field_defs WHERE object_type = ?`, input.object_type).one().n as number;
    this.sql.exec(
      `INSERT INTO field_defs (id, object_type, key, label, type, options, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.object_type,
      key,
      input.label,
      input.type,
      JSON.stringify(input.options ?? []),
      position,
      Date.now(),
    );
    this.event("created", "fields", id, actor.id, { key, label: input.label });
    this.broadcast({ type: "change", object_type: "fields", id, op: "create", actor_id: actor.id });
    return parseRow(this.sql.exec(`SELECT * FROM field_defs WHERE id = ?`, id).one());
  }

  async deleteFieldDef(id: string, actor: Actor): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      const def = this.sql.exec(`SELECT * FROM field_defs WHERE id = ?`, id).toArray()[0];
      if (!def) throw new AppError("not_found", "Field not found");
      this.sql.exec(`DELETE FROM field_defs WHERE id = ?`, id);
      this.sql.exec(`UPDATE ${def.object_type as string} SET custom = json_remove(custom, ?)`, `$.${def.key as string}`);
      this.event("deleted", "fields", id, actor.id, { key: def.key });
    });
    this.broadcast({ type: "change", object_type: "fields", id, op: "delete", actor_id: actor.id });
  }

  // ---------------------------------------------------------------- live updates

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
    const userId = request.headers.get("x-user-id");
    if (!userId) return new Response("Forbidden", { status: 403 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [`user:${userId}`]);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(): Promise<void> {
    // Clients only listen. Keep-alive pings are answered by the auto-response.
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
  }

  /** Disconnect a user (e.g. removed from the workspace). */
  async disconnectUser(userId: string): Promise<void> {
    for (const ws of this.ctx.getWebSockets(`user:${userId}`)) ws.close(4403, "Access revoked");
  }

  private broadcast(event: ChangeEvent) {
    const msg = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(msg);
      } catch {
        // Socket closing; ignore.
      }
    }
  }

  // ---------------------------------------------------------------- internals

  private rows(query: string, ...args: SqlStorageValue[]): Values[] {
    return this.sql.exec(query, ...args).toArray().map(parseRow);
  }

  private event(type: string, objectType: string, objectId: string | null, actorId: string | null, data: Values = {}) {
    this.sql.exec(
      `INSERT INTO events (type, object_type, object_id, actor_id, data, at) VALUES (?, ?, ?, ?, ?, ?)`,
      type,
      objectType,
      objectId,
      actorId,
      JSON.stringify(data),
      Date.now(),
    );
  }

  private insertRecord(type: ObjectType, input: Values, actor: Actor): string {
    const values = this.prepareValues(type, input, null);
    if (type === "deals") {
      if (!values.pipeline_id) {
        const p = this.sql.exec(`SELECT id FROM pipelines ORDER BY position LIMIT 1`).toArray()[0];
        if (!p) throw new AppError("bad_request", "Create a pipeline first");
        values.pipeline_id = p.id;
      }
      if (!values.stage_id) {
        values.stage_id = this.sql
          .exec(`SELECT id FROM stages WHERE pipeline_id = ? ORDER BY position LIMIT 1`, values.pipeline_id as string)
          .one().id;
      }
      this.assertStage(values.pipeline_id as string, values.stage_id as string);
      values.stage_changed_at = Date.now();
    }
    const id = ulid();
    const now = Date.now();
    const cols = ["id", ...Object.keys(values), "created_by", "created_at", "updated_at"];
    this.sql.exec(
      `INSERT INTO ${type} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
      id,
      ...(Object.values(values) as SqlStorageValue[]),
      actor.id,
      now,
      now,
    );
    this.event("created", type, id, actor.id);
    this.index(type, id);
    return id;
  }

  /** Validate references, uniqueness and custom fields; returns DB-ready column values. */
  private prepareValues(type: ObjectType, input: Values, current: Row | null): Values {
    const values: Values = {};
    for (const col of WRITABLE[type]) {
      if (input[col] !== undefined) values[col] = input[col] ?? null;
    }
    if (type === "tasks" && input.done !== undefined) {
      values.done_at = input.done ? (current?.done_at ?? Date.now()) : null;
    }
    if (HAS_CUSTOM[type] && input.custom !== undefined) {
      const merged = { ...(current ? JSON.parse(current.custom as string) : {}), ...this.validateCustom(type, input.custom as Values) };
      for (const k of Object.keys(merged)) if (merged[k] === null) delete merged[k];
      values.custom = JSON.stringify(merged);
    }

    const merged = { ...(current ?? {}), ...values } as Row;
    if (values.company_id) this.assertExists("companies", values.company_id as string);
    if (values.person_id) this.assertExists("people", values.person_id as string);
    if (type === "deals" && (values.stage_id || values.pipeline_id) && current) {
      if (values.pipeline_id && !values.stage_id) {
        values.stage_id = this.sql
          .exec(`SELECT id FROM stages WHERE pipeline_id = ? ORDER BY position LIMIT 1`, values.pipeline_id as string)
          .toArray()[0]?.id;
        merged.stage_id = values.stage_id as string;
      }
      this.assertStage(merged.pipeline_id as string, merged.stage_id as string);
    }
    if (type === "tasks" && (values.related_id || values.related_type)) {
      if (!merged.related_type || !merged.related_id) throw new AppError("validation", "Related record needs a type and id");
      this.assertExists(merged.related_type as ObjectType, merged.related_id as string);
    }
    this.assertUnique(type, merged, current?.id as string | undefined);
    return values;
  }

  private assertExists(type: ObjectType, id: string) {
    if (!this.sql.exec(`SELECT 1 FROM ${type} WHERE id = ? AND deleted_at IS NULL`, id).toArray().length) {
      throw new AppError("validation", `Linked ${type === "people" ? "person" : type.replace(/s$/, "").replace(/ie$/, "y")} not found`);
    }
  }

  private assertStage(pipelineId: string, stageId: string) {
    if (!this.sql.exec(`SELECT 1 FROM stages WHERE id = ? AND pipeline_id = ?`, stageId, pipelineId).toArray().length) {
      throw new AppError("validation", "Stage does not belong to this pipeline");
    }
  }

  /** Dedupe at the door: one person per email, one company per domain. */
  private assertUnique(type: ObjectType, row: Row, selfId?: string) {
    const check = (col: string, label: string) => {
      const v = row[col];
      if (v === null || v === undefined) return;
      const dup = this.sql
        .exec(`SELECT id FROM ${type} WHERE ${col} = ? AND deleted_at IS NULL AND id <> ?`, v, selfId ?? "")
        .toArray()[0];
      if (dup) throw new AppError("conflict", `A record with this ${label} already exists (${dup.id})`);
    };
    if (type === "people") check("email", "email");
    if (type === "companies") check("domain", "domain");
  }

  private validateCustom(type: ObjectType, custom: Values): Values {
    const defs = new Map(this.rows(`SELECT * FROM field_defs WHERE object_type = ?`, type).map((d) => [d.key as string, d]));
    const out: Values = {};
    for (const [key, value] of Object.entries(custom)) {
      const def = defs.get(key);
      if (!def) throw new AppError("validation", `Unknown field "${key}"`);
      if (value === null || value === "") {
        out[key] = null;
        continue;
      }
      const ok = (() => {
        switch (def.type) {
          case "text":
            return typeof value === "string";
          case "number":
            return typeof value === "number" && Number.isFinite(value);
          case "checkbox":
            return typeof value === "boolean";
          case "date":
            return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
          case "url":
            return typeof value === "string" && /^https?:\/\/\S+$/i.test(value);
          case "select":
            return typeof value === "string" && (def.options as unknown as string[]).includes(value);
          default:
            return false;
        }
      })();
      if (!ok) throw new AppError("validation", `Invalid value for "${def.label}"`);
      out[key] = value;
    }
    return out;
  }

  private onStageChange(dealId: string, fromId: string, toId: string, actorId: string, now: number) {
    const from = this.sql.exec(`SELECT name FROM stages WHERE id = ?`, fromId).toArray()[0]?.name ?? "—";
    const to = this.sql.exec(`SELECT name, kind FROM stages WHERE id = ?`, toId).one();
    this.sql.exec(
      `UPDATE deals SET stage_changed_at = ?, closed_at = ? WHERE id = ?`,
      now,
      to.kind === "open" ? null : now,
      dealId,
    );
    this.insertActivity(
      { type: "system", subject: `Stage changed from ${from} to ${to.name}`, actor_id: actorId, metadata: { from: fromId, to: toId } },
      [["deals", dealId]],
    );
  }

  private insertActivity(
    a: {
      type: string;
      subject?: string | null;
      body?: string | null;
      direction?: string | null;
      occurred_at?: number;
      actor_id: string | null;
      source?: string;
      external_id?: string | null;
      metadata?: Values;
    },
    links: [string, string][],
  ): string {
    const id = ulid();
    const now = Date.now();
    const at = a.occurred_at ?? now;
    this.sql.exec(
      `INSERT INTO activities (id, type, subject, body, direction, occurred_at, actor_id, source, external_id, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      a.type,
      a.subject ?? null,
      a.body ?? null,
      a.direction ?? null,
      at,
      a.actor_id,
      a.source ?? "app",
      a.external_id ?? null,
      JSON.stringify(a.metadata ?? {}),
      now,
    );
    for (const [type, oid] of links) {
      this.sql.exec(
        `INSERT OR IGNORE INTO activity_links (activity_id, object_type, object_id, occurred_at) VALUES (?, ?, ?, ?)`,
        id,
        type,
        oid,
        at,
      );
      if (a.type !== "system") {
        this.sql.exec(
          `UPDATE ${type} SET last_activity_at = max(coalesce(last_activity_at, 0), ?) WHERE id = ?`,
          at,
          oid,
        );
      }
    }
    if (a.type !== "system") this.index("activities", id);
    this.event("created", "activities", id, a.actor_id, { type: a.type });
    return id;
  }

  private insertPipeline(name: string, stages: { name: string; probability: number; kind: string }[]): string {
    const id = ulid();
    const position = this.sql.exec(`SELECT count(*) AS n FROM pipelines`).one().n as number;
    this.sql.exec(`INSERT INTO pipelines (id, name, position, created_at) VALUES (?, ?, ?, ?)`, id, name, position, Date.now());
    stages.forEach((s, i) =>
      this.sql.exec(
        `INSERT INTO stages (id, pipeline_id, name, position, probability, kind) VALUES (?, ?, ?, ?, ?, ?)`,
        ulid(),
        id,
        s.name,
        i,
        s.probability,
        s.kind,
      ),
    );
    return id;
  }

  private findOrCreateCompanyForEmail(email: string, actor: Actor): string | null {
    const domain = email.split("@")[1]?.toLowerCase();
    if (!domain || FREEMAIL.has(domain)) return null;
    const existing = this.sql.exec(`SELECT id FROM companies WHERE domain = ? AND deleted_at IS NULL`, domain).toArray()[0];
    if (existing) return existing.id as string;
    const label = domain.split(".").slice(-2, -1)[0] ?? domain;
    return this.insertRecord("companies", { name: label.charAt(0).toUpperCase() + label.slice(1), domain }, actor);
  }

  private findOrCreateCompanyByName(name: string, actor: Actor): string {
    const existing = this.sql
      .exec(`SELECT id FROM companies WHERE lower(name) = lower(?) AND deleted_at IS NULL LIMIT 1`, name.trim())
      .toArray()[0];
    if (existing) return existing.id as string;
    return this.insertRecord("companies", { name: name.trim().slice(0, 200) }, actor);
  }

  // Search index maintenance --------------------------------------------------

  private index(type: string, id: string) {
    let doc: { title: string; body: string } | null = null;
    if (type === "activities") {
      const a = this.sql.exec(`SELECT subject, body FROM activities WHERE id = ?`, id).toArray()[0];
      if (a) doc = { title: (a.subject as string) ?? "", body: ((a.body as string) ?? "").slice(0, 20_000) };
    } else {
      const r = this.sql.exec(`SELECT * FROM ${type} WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0];
      if (r) doc = searchDoc(type as ObjectType, r);
    }
    if (!doc) return this.unindex(type, id);
    this.sql.exec(`INSERT OR IGNORE INTO search_keys (object_type, object_id) VALUES (?, ?)`, type, id);
    const rowid = this.sql.exec(`SELECT rowid FROM search_keys WHERE object_type = ? AND object_id = ?`, type, id).one().rowid;
    this.sql.exec(`DELETE FROM search WHERE rowid = ?`, rowid);
    this.sql.exec(`INSERT INTO search (rowid, title, body) VALUES (?, ?, ?)`, rowid, doc.title, doc.body);
  }

  private unindex(type: string, id: string) {
    const k = this.sql.exec(`SELECT rowid FROM search_keys WHERE object_type = ? AND object_id = ?`, type, id).toArray()[0];
    if (!k) return;
    this.sql.exec(`DELETE FROM search WHERE rowid = ?`, k.rowid);
    this.sql.exec(`DELETE FROM search_keys WHERE rowid = ?`, k.rowid);
  }
}

// ------------------------------------------------------------------ helpers

function searchDoc(type: ObjectType, r: Row): { title: string; body: string } {
  const s = (v: SqlStorageValue) => (v == null ? "" : String(v));
  switch (type) {
    case "people":
      return { title: `${s(r.first_name)} ${s(r.last_name)}`.trim(), body: [r.email, r.title, r.phone].map(s).join(" ") };
    case "companies":
      return { title: s(r.name), body: [r.domain, r.industry, r.description].map(s).join(" ") };
    case "deals":
      return { title: s(r.name), body: "" };
    case "tasks":
      return { title: s(r.title), body: s(r.notes) };
  }
}

/** Turn free text into a safe FTS5 prefix query: every word must match. */
export function ftsQuery(text: string): string | null {
  const words = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}@.]+/u)
    .map((w) => w.replace(/["]/g, ""))
    .filter((w) => w.length > 0)
    .slice(0, 8);
  if (!words.length) return null;
  return words.map((w) => `"${w}"*`).join(" ");
}

function parseRow(row: Row): Values {
  const out: Values = { ...row };
  for (const k of ["custom", "metadata", "options", "data"]) {
    if (typeof out[k] === "string") {
      try {
        out[k] = JSON.parse(out[k] as string);
      } catch {
        // leave as string
      }
    }
  }
  return out;
}

function encodeCursor(v: [SqlStorageValue, string]): string {
  return btoa(JSON.stringify(v));
}
function decodeCursor(c: string): [SqlStorageValue, string] {
  try {
    const v = JSON.parse(atob(c));
    if (Array.isArray(v) && v.length === 2 && typeof v[1] === "string") return v as [SqlStorageValue, string];
  } catch {
    // fall through
  }
  throw new AppError("bad_request", "Invalid cursor");
}

function splitName(name: string | null | undefined, email: string): [string, string | null] {
  const clean = (name ?? "").replace(/["']/g, "").trim();
  if (clean && !clean.includes("@")) {
    const parts = clean.split(/\s+/);
    return [parts[0], parts.slice(1).join(" ") || null];
  }
  const local = email.split("@")[0].split(/[._-]+/).filter(Boolean);
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  return [cap(local[0] ?? email), local.length > 1 ? local.slice(1).map(cap).join(" ") : null];
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
}
