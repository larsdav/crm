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
import type {
  AutomationAction,
  AutomationInput,
  AutomationTrigger,
  ChangeEvent,
  FieldDefInput,
  ListQuery,
  ObjectDefInput,
  ObjectType,
  Page,
} from "../../shared/schema";
import { AppError } from "../lib/errors";
import { DAY, randomToken, sha256, ulid } from "../lib/util";
import type { QueueMessage, WebhookEvent } from "../queue";
import { aiEnabled } from "../ai";
import { TENANT_MIGRATIONS } from "./tenant-schema";
import { buildCatalog, type ReportObjectInfo, type ReportSpec } from "../../shared/reports";
import { compileReport } from "../reports";
import { isReservedDomain } from "../enrich";
import { batchesBySize, fitWebhookEvent } from "../lib/batch";
import { computeTotals, type ProductInput, type QuoteInput, type QuoteSettings, type QuoteStatus, quotePatch, quoteSettingsInput } from "../../shared/quotes";
import { MAX_OBJECT_DEFS, type objectDefPatch } from "../../shared/schema";
import {
  DEFAULT_FORM_FIELDS,
  type bookingLinkInput,
  type bookingLinkPatch,
  type chatAlertInput,
  type chatAlertPatch,
  type ChatAlertEvent,
  type emailSettingsInput,
  type emailTemplateInput,
  type leadFormInput,
  type leadFormPatch,
  type leadRoutingRuleInput,
  type leadRoutingRulePatch,
  type pipelineUpdateInput,
  type publicBookingSubmitInput,
  type reportScheduleInput,
  type reportSchedulePatch,
  type revenueGoalInput,
  type savedViewInput,
  type savedViewPatch,
  type sequenceInput,
  type sequencePatch,
  type stagePlaybookInput,
  type tagInput,
} from "../../shared/extras";
import { createHash } from "node:crypto";
import type { z } from "zod";
import { isValidSlot } from "../../shared/booking";
import { DEFAULT_MEMBER_PERMISSIONS, type MemberPermission, type MemberPermissions } from "../../shared/permissions";
import {
  assertActivityVisibleTo,
  assertRecordVisibleTo,
  assertVisibleTo as assertRowVisibleTo,
  getVisibilityMode,
  isOwnerOnly as isOwnerOnlyMode,
  type ViewerScope,
} from "./visibility";
import {
  applyListFilters,
  decodeCursor,
  encodeCursor,
  fill,
  ftsQuery,
  HAS_CUSTOM,
  parseRow,
  recordTitle,
  searchDoc,
  slugify,
  splitName,
} from "./filters";
import {
  listDeletedRecords,
  purgeOneDeletedRecord,
  purgeTrashRecords,
  trashRetentionCutoff,
  type TrashItem,
  type TrashPurgeResult,
} from "./trash";
import { sendMail } from "../lib/mail";

export { ftsQuery, type ViewerScope };

type Row = Record<string, SqlStorageValue>;
type Values = Record<string, unknown>;
export interface Actor {
  id: string;
}

/** Tables included in exports/backups, with their primary-key columns (for keyset paging). */
export const EXPORT_TABLES: Record<string, string[]> = {
  pipelines: ["id"],
  stages: ["id"],
  companies: ["id"],
  people: ["id"],
  deals: ["id"],
  tasks: ["id"],
  activities: ["id"],
  activity_links: ["object_type", "object_id", "activity_id"],
  field_defs: ["id"],
  object_defs: ["id"],
  records: ["id"],
  automations: ["id"],
  reports: ["id"],
  meta: ["key"],
  products: ["id"],
  quotes: ["id"],
  quote_lines: ["id"],
  saved_views: ["id"],
  email_templates: ["id"],
  deal_people: ["deal_id", "person_id"],
  attachments: ["id"],
  lead_forms: ["id"],
  sequences: ["id"],
  sequence_enrollments: ["id"],
  revenue_goals: ["id"],
  tags: ["id"],
  record_tags: ["object_type", "object_id", "tag_id"],
  notifications: ["id"],
  booking_links: ["id"],
  bookings: ["id"],
  chat_alerts: ["id"],
  lead_routing_rules: ["id"],
  stage_playbooks: ["stage_id"],
  deal_checklist_progress: ["deal_id", "stage_id", "item_id"],
  report_schedules: ["id"],
  email_tracking: ["id"],
  email_tracking_links: ["id"],
  events: ["seq"],
};

/** Columns a client may write, per object type. Anything else is ignored. */
const WRITABLE: Record<ObjectType, readonly string[]> = {
  people: ["first_name", "last_name", "email", "phone", "title", "company_id", "owner_id", "linkedin_url"],
  companies: ["name", "domain", "industry", "size", "description", "owner_id", "phone", "street", "city", "state", "postal_code"],
  deals: ["name", "pipeline_id", "stage_id", "amount_minor", "currency", "close_date", "company_id", "person_id", "owner_id", "lost_reason"],
  tasks: ["title", "notes", "due_at", "recurrence", "assignee_id", "related_type", "related_id"],
  records: ["object_id", "name", "company_id", "person_id", "deal_id", "owner_id"],
};

/** SQL expressions used for sorting, keyed by sort option. Fixed strings only. */
const NAME_EXPR: Record<ObjectType, string> = {
  people: "lower(t.first_name || ' ' || coalesce(t.last_name, ''))",
  companies: "lower(t.name)",
  deals: "lower(t.name)",
  tasks: "lower(t.title)",
  records: "lower(t.name)",
};
const SORTS = {
  updated_desc: { expr: () => "t.updated_at", dir: "DESC" },
  created_desc: { expr: () => "t.created_at", dir: "DESC" },
  name_asc: { expr: (t: ObjectType) => NAME_EXPR[t], dir: "ASC" },
  name_desc: { expr: (t: ObjectType) => NAME_EXPR[t], dir: "DESC" },
  activity_desc: { expr: () => "coalesce(t.last_activity_at, 0)", dir: "DESC" },
  activity_asc: { expr: () => "coalesce(t.last_activity_at, 0)", dir: "ASC" },
  amount_desc: { expr: () => "coalesce(t.amount_minor, 0)", dir: "DESC" },
  amount_asc: { expr: () => "coalesce(t.amount_minor, 0)", dir: "ASC" },
  close_date_asc: { expr: () => "coalesce(t.close_date, '9999-12-31')", dir: "ASC" },
  close_date_desc: { expr: () => "coalesce(t.close_date, '0000-01-01')", dir: "DESC" },
  due_asc: { expr: () => "coalesce(t.due_at, 9007199254740991)", dir: "ASC" },
} as const;

/**
 * Per-record counts that cost a lookup each. List-style reads work them out only for the rows they
 * return (`withCounts`), never for every row that matches before sorting and limiting.
 * contact_count looks at the people on the deal's latest 50 activities, so a deal with years of
 * email doesn't read every one of them.
 */
const COUNTS: Partial<Record<ObjectType, string>> = {
  companies: `(SELECT count(*) FROM people p WHERE p.company_id = t.id AND p.deleted_at IS NULL) AS people_count,
              (SELECT count(*) FROM deals d WHERE d.company_id = t.id AND d.deleted_at IS NULL) AS deals_count`,
  deals: `(SELECT count(*) FROM tasks k WHERE k.related_type = 'deals' AND k.related_id = t.id AND k.done_at IS NULL AND k.deleted_at IS NULL) AS open_tasks,
          (SELECT count(*) FROM (SELECT t.person_id AS pid WHERE t.person_id IS NOT NULL
             UNION SELECT dp.person_id FROM deal_people dp WHERE dp.deal_id = t.id
             UNION SELECT l2.object_id FROM (SELECT activity_id FROM activity_links WHERE object_type = 'deals' AND object_id = t.id
                                             ORDER BY occurred_at DESC LIMIT 50) l
                   CROSS JOIN activity_links l2 ON l2.activity_id = l.activity_id AND l2.object_type = 'people')) AS contact_count`,
};

/** Each type's row with its joined names, without the per-record counts. */
const BASE_SELECT: Record<ObjectType, string> = {
  people: `SELECT t.*, c.name AS company_name FROM people t LEFT JOIN companies c ON c.id = t.company_id`,
  companies: `SELECT t.* FROM companies t`,
  deals: `SELECT t.*, s.name AS stage_name, s.kind AS stage_kind, s.probability AS stage_probability, s.rotting_days AS stage_rotting_days,
          c.name AS company_name, p.first_name || coalesce(' ' || p.last_name, '') AS person_name,
          p.email AS person_email, p.first_name AS person_first_name, p.last_name AS person_last_name
          FROM deals t JOIN stages s ON s.id = t.stage_id
          LEFT JOIN companies c ON c.id = t.company_id LEFT JOIN people p ON p.id = t.person_id`,
  tasks: `SELECT t.* FROM tasks t`,
  records: `SELECT t.*, o.singular AS object_singular, o.plural AS object_plural, o.icon AS object_icon,
            c.name AS company_name, p.first_name || coalesce(' ' || p.last_name, '') AS person_name, d.name AS deal_name
            FROM records t JOIN object_defs o ON o.id = t.object_id
            LEFT JOIN companies c ON c.id = t.company_id LEFT JOIN people p ON p.id = t.person_id LEFT JOIN deals d ON d.id = t.deal_id`,
};

/** Large documents a list page leaves out (often several KB per company); opening the record returns them. */
const LIST_OMIT: Partial<Record<ObjectType, string[]>> = { companies: ["enrichment", "public_records"] };

/** One record with everything, counts included: for reads of a single row by id. */
const SELECT = Object.fromEntries(
  (Object.keys(BASE_SELECT) as ObjectType[]).map((t) => [t, COUNTS[t] ? BASE_SELECT[t].replace(/^SELECT t\.\*/, `SELECT t.*, ${COUNTS[t]}`) : BASE_SELECT[t]]),
) as Record<ObjectType, string>;
export const AUTO_ENRICH_PER_DAY = 100;
/** Events the audit log's "Security & admin" filter shows. */
export const SECURITY_EVENT_TYPES = [
  "member_invited",
  "member_role_changed",
  "member_removed",
  "ownership_transferred",
  "api_key_created",
  "api_key_revoked",
  "csv_exported",
  "privacy_exported",
  "privacy_erased",
  "rewound",
  "member_permissions_changed",
  "visibility_mode_changed",
  "sso_configured",
  "sso_removed",
  "trash_emptied",
  "permanently_deleted",
];
const MAX_BOOKINGS_PER_LINK_PER_DAY = 40;
/**
 * A quote "valid until 2 Dec" is valid until 2 Dec has ended everywhere, i.e. in the last time
 * zone (UTC-12). Comparing with the UTC date expired quotes up to a day early in the Americas.
 */
const latestDateOnEarth = (now = Date.now()) => new Date(now - 12 * 3_600_000).toISOString().slice(0, 10);
/** Suppression-list key: a hash of the address, so opt-outs survive erasure without keeping the address. */
const emailKey = (email: string) => createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
/** Ids per `IN (...)` list: Durable Object SQLite allows at most 100 bound values per statement. */
const MAX_IN = 90;
/**
 * Timeline columns. Long email bodies are cut short so a page of 50 can't run to megabytes; the
 * full text is one request away (getActivity). List new activity columns here too.
 */
export const TIMELINE_BODY_CHARS = 5000;
const TIMELINE_COLS = `a.id, a.type, a.subject, a.direction, a.occurred_at, a.actor_id, a.source, a.external_id, a.metadata,
  a.created_at, a.deleted_at, a.pinned, a.updated_at,
  CASE WHEN a.type = 'email' AND length(a.body) > ${TIMELINE_BODY_CHARS} THEN substr(a.body, 1, ${TIMELINE_BODY_CHARS}) ELSE a.body END AS body,
  coalesce(a.type = 'email' AND length(a.body) > ${TIMELINE_BODY_CHARS}, 0) AS body_truncated`;
const RECORD_LINK_COL = { companies: "company_id", people: "person_id", deals: "deal_id" } as const;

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

/** Daily caps per workspace (UTC day). Per-user email caps live in the control plane. */
/**
 * Per-workspace daily caps. ai_embed/ai_extract bound background AI cost (indexing activities for
 * search, suggesting tasks from emails); interactive AI has its own per-user rate limit.
 */
export const DAILY_LIMITS = { email: 500, enrich: 300, records: 300, invites: 50, ai_embed: 3000, ai_extract: 300, ai_interactive: 500, lead_forms: 500 } as const;
/** How long history that nobody reads any more is kept. The audit log (events) is kept longest. */
export const RETENTION_DAYS = { events: 730, automation_runs: 90, suggestions: 90 } as const;

export class WorkspaceDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private dispatchScheduled = false;
  private dashboardCache = new Map<string, { seq: number; value: Values }>();
  /** Set once the workspace is deleted: this instance has no tables left, so background work must stop. */
  private wiped = false;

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
  async init(workspaceId: string, opts: { seed?: boolean } = {}): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`INSERT OR IGNORE INTO meta (key, value) VALUES ('workspace_id', ?)`, workspaceId);
      const has = this.sql.exec(`SELECT 1 FROM pipelines LIMIT 1`).toArray().length > 0;
      if (!has && opts.seed !== false) {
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

  async list(type: ObjectType, q: ListQuery, viewer?: ViewerScope): Promise<Page<Values>> {
    const where: string[] = ["t.deleted_at IS NULL"];
    const args: SqlStorageValue[] = [];

    if (this.isOwnerOnly(viewer)) {
      where.push(type === "tasks" ? "t.assignee_id = ?" : "t.owner_id = ?");
      args.push(viewer!.userId);
    }
    if (q.q) {
      const match = ftsQuery(q.q);
      if (match) {
        where.push(`t.id IN (SELECT k.object_id FROM search JOIN search_keys k ON k.rowid = search.rowid
                    WHERE search MATCH ? AND k.object_type = ?)`);
        args.push(match, type);
      }
    }
    if (q.owner_id) {
      const ownerCol = type === "tasks" ? "t.assignee_id" : "t.owner_id";
      if (q.owner_id === "unassigned") {
        where.push(`${ownerCol} IS NULL`);
      } else {
        where.push(`${ownerCol} = ?`);
        args.push(q.owner_id);
      }
    }
    if (type === "records") {
      // Records of deleted object types stay hidden.
      where.push("o.deleted_at IS NULL");
      if (q.object_id) where.push("t.object_id = ?"), args.push(q.object_id);
    }
    if (q.company_id && (type === "people" || type === "deals" || type === "records")) {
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
    if (q.tag_id && (type === "people" || type === "companies" || type === "deals")) {
      // Driven from the tag's own rows, so a rare tag doesn't mean checking every record.
      where.push(`t.id IN (SELECT rt.object_id FROM record_tags rt WHERE rt.tag_id = ? AND rt.object_type = ?)`);
      args.push(q.tag_id, type);
    }
    if (q.stale_days && type !== "tasks") {
      const cutoff = Date.now() - q.stale_days * DAY;
      where.push(`coalesce(t.last_activity_at, t.created_at) < ?`);
      args.push(cutoff);
    }
    if (q.filters?.length) {
      applyListFilters(type, q.filters, where, args);
    }

    const sortKey = q.sort ?? (type === "tasks" ? "due_asc" : "updated_desc");
    if ((/^(amount|close_date)_/.test(sortKey) && type !== "deals") || (sortKey.startsWith("activity_") && !["people", "companies", "deals"].includes(type))) {
      throw new AppError("validation", `${type} can't be sorted that way`);
    }
    const sort = SORTS[sortKey];
    const expr = sort.expr(type);
    const cmp = sort.dir === "DESC" ? "<" : ">";
    if (q.cursor) {
      const [value, id] = decodeCursor(q.cursor);
      // The leading range term is redundant but lets SQLite seek to the page instead of scanning from the top.
      where.push(`${expr} ${cmp}= ? AND (${expr} ${cmp} ? OR (${expr} = ? AND t.id ${cmp} ?))`);
      args.push(value, value, value, id);
    }

    const rows = this.sql
      .exec(
        `SELECT * FROM (${BASE_SELECT[type]} WHERE ${where.join(" AND ")}
         ORDER BY ${expr} ${sort.dir}, t.id ${sort.dir} LIMIT ?)`,
        ...args,
        q.limit + 1,
      )
      .toArray();
    // Sort value for the cursor, computed the same way in a second cheap pass.
    const items = this.withCounts(
      type,
      rows.slice(0, q.limit).map((r) => {
        for (const k of LIST_OMIT[type] ?? []) delete r[k];
        return parseRow(r);
      }),
    );
    if ((type === "people" || type === "companies" || type === "deals") && items.length) {
      const tagMap = this.tagsForRecords(type, items.map((i) => i.id as string));
      for (const item of items) item.tags = tagMap.get(item.id as string) ?? [];
    }
    let next_cursor: string | null = null;
    if (rows.length > q.limit) {
      const last = items[items.length - 1];
      const v = this.sql.exec(`SELECT ${expr} AS v FROM ${type} t WHERE t.id = ?`, last.id).one().v;
      next_cursor = encodeCursor([v, last.id as string]);
    }
    return { items, next_cursor };
  }

  async get(type: ObjectType, id: string, viewer?: ViewerScope): Promise<Values & { related: Values }> {
    // Trashed records are only reachable through the trash.
    const row = this.sql.exec(`${SELECT[type]} WHERE t.id = ? AND t.deleted_at IS NULL`, id).toArray()[0];
    if (!row) throw new AppError("not_found", "Record not found");
    this.assertVisibleTo(type, row, viewer);
    const record = parseRow(row);
    const related: Values = {};
    // Owner-only mode: related lists show only what this person may see, not just the parent record.
    const mine = this.isOwnerOnly(viewer) ? viewer!.userId : null;
    const own = (col: string) => (mine ? ` AND ${col} = ?` : "");
    const ownArg = mine ? [mine] : [];
    if (type === "people") {
      related.deals = this.withCounts(
        "deals",
        this.rows(
          `${BASE_SELECT.deals} WHERE t.id IN (SELECT id FROM deals WHERE person_id = ? UNION SELECT deal_id FROM deal_people WHERE person_id = ?) AND t.deleted_at IS NULL${own("t.owner_id")} ORDER BY t.updated_at DESC LIMIT 50`,
          id,
          id,
          ...ownArg,
        ),
      );
    }
    if (type === "companies") {
      related.people = this.rows(`${SELECT.people} WHERE t.company_id = ? AND t.deleted_at IS NULL${own("t.owner_id")} ORDER BY t.updated_at DESC LIMIT 100`, id, ...ownArg);
      related.deals = this.withCounts("deals", this.rows(`${BASE_SELECT.deals} WHERE t.company_id = ? AND t.deleted_at IS NULL${own("t.owner_id")} ORDER BY t.updated_at DESC LIMIT 50`, id, ...ownArg));
    }
    if (type === "people" || type === "companies" || type === "deals") {
      related.records = this.rows(
        `${SELECT.records} WHERE t.${RECORD_LINK_COL[type]} = ? AND t.deleted_at IS NULL AND o.deleted_at IS NULL${own("t.owner_id")}
         ORDER BY o.position, t.updated_at DESC LIMIT 200`,
        id,
        ...ownArg,
      );
    }
    if (type === "deals") {
      related.quotes = this.rows(
        `SELECT id, number, revision_number, title, status, currency, total_minor, valid_until, sent_at, updated_at FROM quotes WHERE deal_id = ? AND deleted_at IS NULL ORDER BY number DESC LIMIT 100`,
        id,
      );
      related.contacts = this.rows(
        `SELECT dp.person_id AS id, dp.role, p.first_name, p.last_name, p.email, p.title, c.name AS company_name
         FROM deal_people dp JOIN people p ON p.id = dp.person_id LEFT JOIN companies c ON c.id = p.company_id
         WHERE dp.deal_id = ? AND p.deleted_at IS NULL${own("p.owner_id")} ORDER BY dp.created_at ASC LIMIT 100`,
        id,
        ...ownArg,
      );
    }
    if (type !== "tasks") {
      related.tasks = this.rows(
        `SELECT * FROM tasks WHERE related_type = ? AND related_id = ? AND deleted_at IS NULL${own("assignee_id")} ORDER BY done_at IS NOT NULL, due_at LIMIT 200`,
        type,
        id,
        ...ownArg,
      );
      related.attachments = this.rows(
        `SELECT id, filename, content_type, size_bytes, uploaded_by, created_at FROM attachments WHERE object_type = ? AND object_id = ? ORDER BY created_at DESC LIMIT 200`,
        type,
        id,
      );
    }
    if (type === "people" || type === "companies" || type === "deals") {
      record.tags = this.tagsForRecords(type, [id]).get(id) ?? [];
    }
    if (type === "people" && record.email) {
      const reason = this.suppressionReasonSync(record.email as string);
      record.email_unsubscribed = reason !== null;
      record.email_blocked = reason; // "unsubscribed" | "bounced" | null
    }
    return { ...record, related };
  }

  async timeline(
    type: ObjectType,
    id: string,
    cursor?: string,
    limit = 50,
    filterType?: string,
    viewer?: ViewerScope,
  ): Promise<Page<Values> & { pinned_items?: Values[] }> {
    if (viewer && this.isOwnerOnly(viewer)) {
      const target = this.sql.exec(`SELECT * FROM ${type} WHERE id = ?`, id).toArray()[0];
      if (!target) throw new AppError("not_found", "Record not found");
      this.assertVisibleTo(type, target, viewer);
    }
    const baseArgs: SqlStorageValue[] = [type, id];
    let typeClause = "";
    if (filterType === "calls_meetings") {
      typeClause = "AND a.type IN ('call', 'meeting')";
    } else if (filterType && ["note", "email", "call", "meeting", "system"].includes(filterType)) {
      typeClause = "AND a.type = ?";
      baseArgs.push(filterType);
    }
    const args: SqlStorageValue[] = [...baseArgs];
    let extra = "";
    if (cursor) {
      const [at, aid] = decodeCursor(cursor);
      extra = "AND (l.occurred_at < ? OR (l.occurred_at = ? AND l.activity_id < ?))";
      args.push(at, at, aid);
    }
    const rows = this.sql
      .exec(
        `SELECT ${TIMELINE_COLS} FROM activity_links l JOIN activities a ON a.id = l.activity_id
         WHERE l.object_type = ? AND l.object_id = ? AND a.deleted_at IS NULL ${typeClause} ${extra}
         ORDER BY l.occurred_at DESC, l.activity_id DESC LIMIT ?`,
        ...args,
        limit + 1,
      )
      .toArray()
      .map(parseRow);
    const items = rows.slice(0, limit);
    const pinned_items = !cursor
      ? this.sql
          .exec(
            // Starts from the few pinned activities (activities_pinned) rather than every activity on the record.
            `SELECT ${TIMELINE_COLS} FROM activities a CROSS JOIN activity_links l ON l.activity_id = a.id AND l.object_type = ? AND l.object_id = ?
             WHERE a.pinned = 1 AND a.deleted_at IS NULL ${typeClause}
             ORDER BY l.occurred_at DESC, l.activity_id DESC LIMIT 20`,
            ...baseArgs,
          )
          .toArray()
          .map(parseRow)
      : undefined;

    const allItems = pinned_items ? [...items, ...pinned_items] : items;
    for (const item of allItems) item.body_truncated = Boolean(item.body_truncated);
    const emailIds = [...new Set(allItems.filter((a) => a.type === "email").map((a) => a.id as string))];
    if (emailIds.length) {
      const ph = emailIds.map(() => "?").join(",");
      const stats = this.rows(
        `SELECT activity_id, opens, first_opened_at, last_opened_at, clicks, first_clicked_at, last_clicked_at FROM email_tracking WHERE activity_id IN (${ph})`,
        ...emailIds,
      );
      const map = new Map(stats.map((s) => [s.activity_id as string, s]));
      for (const item of allItems) {
        const st = map.get(item.id as string);
        if (st) {
          item.tracking = {
            opens: Number(st.opens ?? 0),
            clicks: Number(st.clicks ?? 0),
            first_opened_at: st.first_opened_at ?? null,
            last_opened_at: st.last_opened_at ?? null,
            first_clicked_at: st.first_clicked_at ?? null,
            last_clicked_at: st.last_clicked_at ?? null,
          };
        }
      }
    }
    const last = items[items.length - 1];
    return {
      items,
      next_cursor: rows.length > limit && last ? encodeCursor([last.occurred_at as number, last.id as string]) : null,
      ...(pinned_items ? { pinned_items } : {}),
    };
  }

  async search(text: string, limit = 20, viewer?: ViewerScope): Promise<Row[]> {
    const match = ftsQuery(text);
    if (!match) return [];
    const ownerOnly = this.isOwnerOnly(viewer);
    const fetchLimit = ownerOnly ? Math.min(limit * 4, 100) : limit;
    const rows = this.sql
      .exec(
        `SELECT k.object_type, k.object_id, search.title, snippet(search, 1, '', '', '…', 12) AS snippet,
           -- Where to open the hit: notes/emails and tasks open the record they belong to.
           CASE k.object_type
             WHEN 'activities' THEN (SELECT l.object_type || ':' || l.object_id FROM activity_links l WHERE l.activity_id = k.object_id
                                     ORDER BY CASE l.object_type WHEN 'deals' THEN 0 WHEN 'people' THEN 1 ELSE 2 END LIMIT 1)
             WHEN 'tasks' THEN (SELECT t.related_type || ':' || t.related_id FROM tasks t WHERE t.id = k.object_id AND t.related_id IS NOT NULL)
             ELSE k.object_type || ':' || k.object_id
           END AS target,
           CASE k.object_type WHEN 'records' THEN (SELECT o.singular FROM records r JOIN object_defs o ON o.id = r.object_id WHERE r.id = k.object_id) END AS kind
         FROM search JOIN search_keys k ON k.rowid = search.rowid
         WHERE search MATCH ? ORDER BY bm25(search, 5.0, 1.0) LIMIT ?`,
        match,
        fetchLimit,
      )
      .toArray();
    if (!ownerOnly) return rows;
    const uid = viewer!.userId;
    const filtered: Row[] = [];
    for (const r of rows) {
      const ot = r.object_type as string;
      const oid = r.object_id as string;
      if (ot === "people" || ot === "companies" || ot === "deals" || ot === "records") {
        const own = this.sql.exec(`SELECT owner_id FROM ${ot} WHERE id = ?`, oid).toArray()[0]?.owner_id;
        if (own !== uid) continue;
      } else if (ot === "tasks") {
        const own = this.sql.exec(`SELECT assignee_id FROM tasks WHERE id = ?`, oid).toArray()[0]?.assignee_id;
        if (own !== uid) continue;
      } else if (ot === "activities") {
        const target = r.target as string | null;
        if (target) {
          const [tt, tid] = target.split(":");
          if (tt === "people" || tt === "companies" || tt === "deals" || tt === "records") {
            const own = this.sql.exec(`SELECT owner_id FROM ${tt} WHERE id = ?`, tid).toArray()[0]?.owner_id;
            if (own !== uid) continue;
          }
        }
      }
      filtered.push(r);
      if (filtered.length >= limit) break;
    }
    return filtered;
  }

  /** The rep's "Today" view: what to do now and what is slipping. */
  async today(userId: string, now = Date.now(), tzOffsetMinutes = 0, viewer?: ViewerScope): Promise<Values> {
    // Unassigned work shows up for everyone, except members of owner-only workspaces (who can't open it).
    const unassigned = (col: string) => (this.isOwnerOnly(viewer) ? "" : ` OR ${col} IS NULL`);
    // Day boundaries are the user's local day. `tzOffsetMinutes` is what the
    // browser's Date.getTimezoneOffset() returns (UTC minus local, in minutes).
    const shift = tzOffsetMinutes * 60_000;
    const local = now - shift;
    const startOfDay = local - (((local % DAY) + DAY) % DAY) + shift;
    const today = new Date(local).toISOString().slice(0, 10);
    const in14 = new Date(local + 14 * DAY).toISOString().slice(0, 10);
    return {
      overdue: this.rows(
        `SELECT * FROM tasks WHERE deleted_at IS NULL AND done_at IS NULL AND (assignee_id = ?${unassigned("assignee_id")})
         AND due_at < ? ORDER BY due_at LIMIT 100`,
        userId,
        startOfDay,
      ),
      due_today: this.rows(
        `SELECT * FROM tasks WHERE deleted_at IS NULL AND done_at IS NULL AND (assignee_id = ?${unassigned("assignee_id")})
         AND due_at >= ? AND due_at < ? ORDER BY due_at LIMIT 100`,
        userId,
        startOfDay,
        startOfDay + DAY,
      ),
      closing_soon: this.withCounts("deals", this.rows(
        `${BASE_SELECT.deals} WHERE t.deleted_at IS NULL AND s.kind = 'open' AND (t.owner_id = ?${unassigned("t.owner_id")})
         AND t.close_date IS NOT NULL AND t.close_date <= ? ORDER BY t.close_date LIMIT 50`,
        userId,
        in14,
      )),
      gone_quiet: this.withCounts("deals", this.rows(
        `${BASE_SELECT.deals} WHERE t.deleted_at IS NULL AND s.kind = 'open' AND (t.owner_id = ?${unassigned("t.owner_id")})
         AND coalesce(t.last_activity_at, t.created_at) < ? ORDER BY coalesce(t.last_activity_at, t.created_at) LIMIT 50`,
        userId,
        now - 14 * DAY,
      )),
      today,
    };
  }

  async pipelines(): Promise<Values[]> {
    const pipelines = this.rows(`SELECT * FROM pipelines ORDER BY position`);
    const stages = this.rows(`SELECT * FROM stages ORDER BY position`);
    return pipelines.map((p) => ({ ...p, stages: stages.filter((s) => s.pipeline_id === p.id) }));
  }

  async objectDefs(): Promise<Values[]> {
    return this.rows(
      `SELECT o.*, (SELECT count(*) FROM records r WHERE r.object_id = o.id AND r.deleted_at IS NULL) AS record_count
       FROM object_defs o WHERE o.deleted_at IS NULL ORDER BY o.position`,
    );
  }

  async createObjectDef(input: ObjectDefInput, actor: Actor): Promise<Values> {
    const id = ulid();
    this.ctx.storage.transactionSync(() => {
      const n = this.sql.exec(`SELECT count(*) AS n FROM object_defs WHERE deleted_at IS NULL`).one().n as number;
      if (n >= MAX_OBJECT_DEFS) throw new AppError("validation", `A workspace can have up to ${MAX_OBJECT_DEFS} custom objects`);
      const dup = this.sql
        .exec(`SELECT 1 FROM object_defs WHERE deleted_at IS NULL AND (lower(singular) = lower(?) OR lower(plural) = lower(?))`, input.singular, input.plural)
        .toArray().length;
      if (dup) throw new AppError("conflict", `A custom object called "${input.plural}" already exists`);
      const position = this.sql.exec(`SELECT coalesce(max(position), -1) + 1 AS p FROM object_defs`).one().p as number;
      this.sql.exec(
        `INSERT INTO object_defs (id, singular, plural, icon, link_companies, link_people, link_deals, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, input.singular, input.plural, input.icon, +input.links.companies, +input.links.people, +input.links.deals, position, Date.now(),
      );
      this.event("created", "objects", id, actor.id, { singular: input.singular, plural: input.plural });
    });
    this.broadcast({ type: "change", object_type: "objects", id, op: "create", actor_id: actor.id });
    return this.objectDef(id);
  }

  async updateObjectDef(id: string, input: z.infer<typeof objectDefPatch>, actor: Actor): Promise<Values> {
    this.ctx.storage.transactionSync(() => {
      const cur = this.sql.exec(`SELECT * FROM object_defs WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0];
      if (!cur) throw new AppError("not_found", "Custom object not found");
      const singular = input.singular ?? (cur.singular as string);
      const plural = input.plural ?? (cur.plural as string);
      const dup = this.sql
        .exec(`SELECT 1 FROM object_defs WHERE deleted_at IS NULL AND id <> ? AND (lower(singular) = lower(?) OR lower(plural) = lower(?))`, id, singular, plural)
        .toArray().length;
      if (dup) throw new AppError("conflict", `A custom object called "${plural}" already exists`);
      const links = { companies: !!cur.link_companies, people: !!cur.link_people, deals: !!cur.link_deals, ...(input.links ?? {}) };
      this.sql.exec(
        `UPDATE object_defs SET singular = ?, plural = ?, icon = ?, link_companies = ?, link_people = ?, link_deals = ? WHERE id = ?`,
        singular, plural, input.icon ?? (cur.icon as string), +links.companies, +links.people, +links.deals, id,
      );
      this.event("updated", "objects", id, actor.id, { singular, plural });
    });
    this.broadcast({ type: "change", object_type: "objects", id, op: "update", actor_id: actor.id });
    return this.objectDef(id);
  }

  /** Removes the object type and soft-deletes its records (they stay in backups and the database). */
  async deleteObjectDef(id: string, actor: Actor): Promise<{ records: number }> {
    let records = 0;
    this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const res = this.sql.exec(`UPDATE object_defs SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL`, now, id);
      if (res.rowsWritten === 0) throw new AppError("not_found", "Custom object not found");
      const ids = this.sql.exec(`SELECT id FROM records WHERE object_id = ? AND deleted_at IS NULL`, id).toArray().map((r) => r.id as string);
      this.sql.exec(`UPDATE records SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE object_id = ? AND deleted_at IS NULL`, now, now, id);
      for (const rid of ids) this.unindex("records", rid);
      this.sql.exec(`UPDATE tasks SET deleted_at = ? WHERE related_type = 'records' AND related_id IN (SELECT id FROM records WHERE object_id = ?) AND deleted_at IS NULL`, now, id);
      records = ids.length;
      this.event("deleted", "objects", id, actor.id, { records });
    });
    this.broadcast({ type: "change", object_type: "objects", id, op: "delete", actor_id: actor.id });
    return { records };
  }

  private objectDef(id: string): Values {
    const r = this.rows(`SELECT * FROM object_defs WHERE id = ?`, id)[0];
    if (!r) throw new AppError("not_found", "Custom object not found");
    return r;
  }

  async fieldDefs(objectType?: string): Promise<Values[]> {
    const rows = objectType
      ? this.rows(`SELECT * FROM field_defs WHERE object_type = ? ORDER BY position`, objectType)
      : this.rows(`SELECT * FROM field_defs ORDER BY object_type, position`);
    return rows;
  }

  /**
   * The audit log, newest first, filtered on the server (so security events aren't buried under
   * record edits) and paged with `before` (an event seq).
   */
  async auditLog(
    limit = 100,
    before?: number,
    f: { security?: boolean; actor_id?: string; object_type?: string; from?: number; to?: number } = {},
  ): Promise<{ items: Values[]; next_before: number | null }> {
    const where: string[] = [];
    const args: SqlStorageValue[] = [];
    if (before) where.push("seq < ?"), args.push(before);
    // Security & admin: access, keys, exports, privacy, and changes to webhooks and automations.
    if (f.security) {
      where.push(`(type IN (${SECURITY_EVENT_TYPES.map(() => "?").join(",")}) OR object_type IN ('webhooks', 'automations'))`);
      args.push(...SECURITY_EVENT_TYPES);
    }
    if (f.actor_id) where.push("actor_id = ?"), args.push(f.actor_id);
    if (f.object_type) where.push("object_type = ?"), args.push(f.object_type);
    if (f.from) where.push("at >= ?"), args.push(f.from);
    if (f.to) where.push("at < ?"), args.push(f.to);
    const items = this.sql
      .exec(`SELECT * FROM events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY seq DESC LIMIT ?`, ...args, limit + 1)
      .toArray()
      .map(parseRow);
    const more = items.length > limit;
    return { items: items.slice(0, limit), next_before: more ? (items[limit - 1].seq as number) : null };
  }

  /** What members may do (admins and owners always may). */
  async memberPermissions(): Promise<MemberPermissions> {
    const raw = this.sql.exec(`SELECT value FROM meta WHERE key = 'member_permissions'`).toArray()[0]?.value;
    return { ...DEFAULT_MEMBER_PERMISSIONS, ...(raw ? (JSON.parse(raw as string) as Partial<MemberPermissions>) : {}) };
  }

  async setMemberPermissions(patch: Partial<MemberPermissions>, actor: Actor): Promise<MemberPermissions> {
    const current = await this.memberPermissions();
    const next = { ...current };
    for (const k of Object.keys(DEFAULT_MEMBER_PERMISSIONS) as MemberPermission[]) if (typeof patch[k] === "boolean") next[k] = patch[k]!;
    this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('member_permissions', ?)`, JSON.stringify(next));
    const changed = Object.fromEntries((Object.keys(next) as MemberPermission[]).filter((k) => next[k] !== current[k]).map((k) => [k, next[k]]));
    if (Object.keys(changed).length) await this.logSecurityEvent("member_permissions_changed", "workspace", null, actor.id, changed);
    return next;
  }

  // ---------------------------------------------------------------- privacy (GDPR / CCPA)

  /** Everything held about one person (data subject access request). */
  async exportPerson(id: string): Promise<Values> {
    const person = this.rows(`SELECT * FROM people WHERE id = ?`, id)[0];
    if (!person) throw new AppError("not_found", "Person not found");
    return {
      format: "crm-person-export/v1",
      exported_at: new Date().toISOString(),
      person,
      company: person.company_id ? (this.rows(`SELECT id, name, domain FROM companies WHERE id = ?`, person.company_id as string)[0] ?? null) : null,
      activities: this.rows(
        `SELECT a.* FROM activity_links l JOIN activities a ON a.id = l.activity_id WHERE l.object_type = 'people' AND l.object_id = ? ORDER BY a.occurred_at`,
        id,
      ),
      deals: this.rows(`SELECT id, name, amount_minor, currency, close_date, created_at FROM deals WHERE person_id = ?`, id),
      tasks: this.rows(`SELECT * FROM tasks WHERE related_type = 'people' AND related_id = ?`, id),
      history: this.rows(`SELECT seq, type, data, at FROM events WHERE object_type = 'people' AND object_id = ? ORDER BY seq`, id),
      quotes: this.rows(
        `SELECT id, number, title, status, currency, total_minor, bill_to, sent_at, sent_to, created_at FROM quotes WHERE json_extract(bill_to, '$.person_id') = ?`,
        id,
      ),
    };
  }

  /**
   * Permanently erase a person. Emails/notes that involve only them are
   * deleted; shared ones are kept but their address and name are redacted.
   * Returns the raw email files and activity ids the caller must also purge
   * (R2 and Vectorize). Backups age out within 30 days.
   */
  async erasePerson(
    id: string,
    actor: Actor,
  ): Promise<{ raw_keys: string[]; activity_ids: string[]; redacted_activity_ids: string[]; deleted: number; redacted: number }> {
    const raw_keys: string[] = [];
    const activity_ids: string[] = [];
    const redacted_activity_ids: string[] = [];
    let deleted = 0;
    let redacted = 0;
    const redactText = (text: string, needles: string[]) => {
      let out = text;
      for (const n of needles) {
        if (!n) continue;
        out = out.replace(new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "[erased]");
      }
      return out;
    };
    this.ctx.storage.transactionSync(() => {
      const person = this.sql.exec(`SELECT * FROM people WHERE id = ?`, id).toArray()[0];
      if (!person) throw new AppError("not_found", "Person not found");
      const email = (person.email as string | null)?.toLowerCase() ?? null;
      const names = [person.first_name, person.last_name].filter(Boolean).join(" ").trim();
      const needles = [email, names.length > 2 ? names : null].filter((x): x is string => !!x);
      const acts = this.sql
        .exec(`SELECT a.id, a.body, a.subject, a.metadata FROM activity_links l JOIN activities a ON a.id = l.activity_id WHERE l.object_type = 'people' AND l.object_id = ?`, id)
        .toArray();
      for (const a of acts) {
        const others = this.sql
          .exec(`SELECT count(*) AS n FROM activity_links WHERE activity_id = ? AND object_type = 'people' AND object_id <> ?`, a.id, id)
          .one().n as number;
        const meta = JSON.parse((a.metadata as string) || "{}");
        if (others === 0) {
          if (meta.raw_key) raw_keys.push(meta.raw_key);
          activity_ids.push(a.id as string);
          this.sql.exec(`DELETE FROM activity_links WHERE activity_id = ?`, a.id);
          this.sql.exec(`DELETE FROM suggestions WHERE activity_id = ?`, a.id);
          this.sql.exec(`DELETE FROM activities WHERE id = ?`, a.id);
          this.unindex("activities", a.id as string);
          deleted++;
        } else {
          const scrub = (v: unknown): unknown =>
            Array.isArray(v)
              ? v.filter((x) => !(email && String(x?.email ?? "").toLowerCase() === email))
              : v && typeof v === "object" && email && String((v as { email?: string }).email ?? "").toLowerCase() === email
                ? { email: "[erased]", name: null }
                : v;
          for (const k of ["from", "to", "cc", "forwarded"]) if (k in meta) meta[k] = scrub(meta[k]);
          const body = redactText((a.body as string) ?? "", needles);
          const subject = a.subject != null ? redactText(a.subject as string, needles) : null;
          this.sql.exec(`UPDATE activities SET subject = ?, body = ?, metadata = ? WHERE id = ?`, subject, body, JSON.stringify(meta), a.id);
          this.sql.exec(`DELETE FROM activity_links WHERE activity_id = ? AND object_type = 'people' AND object_id = ?`, a.id, id);
          this.index("activities", a.id as string);
          redacted_activity_ids.push(a.id as string);
          redacted++;
        }
      }
      const linkedDeals = this.sql.exec(`SELECT id FROM deals WHERE person_id = ? UNION SELECT deal_id AS id FROM deal_people WHERE person_id = ?`, id, id).toArray();
      this.sql.exec(`UPDATE deals SET person_id = NULL WHERE person_id = ?`, id);
      this.sql.exec(`DELETE FROM deal_people WHERE person_id = ?`, id);
      this.sql.exec(`UPDATE records SET person_id = NULL WHERE person_id = ?`, id);
      // Quotes keep a copy of who they were addressed/sent/accepted by: scrub it and drop rendered PDFs.
      const quotes = email
        ? this.sql
            .exec(
              `SELECT id, bill_to, sent_to, accepted_by_email, pdf_key FROM quotes
               WHERE json_extract(bill_to, '$.person_id') = ? OR lower(coalesce(sent_to, '')) = ? OR lower(coalesce(accepted_by_email, '')) = ?`,
              id,
              email,
              email,
            )
            .toArray()
        : this.sql.exec(`SELECT id, bill_to, sent_to, accepted_by_email, pdf_key FROM quotes WHERE json_extract(bill_to, '$.person_id') = ?`, id).toArray();
      for (const q of quotes) {
        const parsedBill = JSON.parse((q.bill_to as string) || "{}") as Record<string, unknown>;
        const matchesBill =
          parsedBill.person_id === id || (!!email && String(parsedBill.person_email ?? "").toLowerCase() === email);
        const bill = matchesBill ? { ...parsedBill, person_id: null, person_name: "[erased]", person_email: null } : parsedBill;
        const sentTo = q.sent_to != null ? "[erased]" : null;
        const acceptedMatch = !!email && String(q.accepted_by_email ?? "").toLowerCase() === email;
        this.sql.exec(
          `UPDATE quotes SET bill_to = ?, sent_to = ?,
             accepted_by_name = CASE WHEN ? THEN '[erased]' ELSE accepted_by_name END,
             accepted_by_email = CASE WHEN ? THEN NULL ELSE accepted_by_email END,
             accepted_ip = CASE WHEN ? THEN NULL ELSE accepted_ip END,
             pdf_key = NULL, pdf_version = NULL WHERE id = ?`,
          JSON.stringify(bill),
          sentTo,
          acceptedMatch ? 1 : 0,
          acceptedMatch ? 1 : 0,
          acceptedMatch ? 1 : 0,
          q.id,
        );
        if (q.pdf_key) raw_keys.push(q.pdf_key as string);
      }
      for (const att of this.sql.exec(`SELECT r2_key FROM attachments WHERE object_type = 'people' AND object_id = ?`, id).toArray()) {
        if (att.r2_key) raw_keys.push(att.r2_key as string);
      }
      this.sql.exec(`DELETE FROM attachments WHERE object_type = 'people' AND object_id = ?`, id);
      this.sql.exec(`DELETE FROM reply_tokens WHERE person_id = ?`, id);
      this.sql.exec(`DELETE FROM unsubscribe_tokens WHERE person_id = ?`, id);
      this.dropCachedSummaries("people", id);
      if (person.company_id) this.dropCachedSummaries("companies", person.company_id as string);
      for (const d of linkedDeals) this.dropCachedSummaries("deals", d.id as string);
      this.sql.exec(`DELETE FROM tasks WHERE related_type = 'people' AND related_id = ?`, id);
      this.sql.exec(`DELETE FROM suggestions WHERE object_type = 'people' AND object_id = ?`, id);
      this.sql.exec(`UPDATE events SET data = '{}' WHERE object_type = 'people' AND object_id = ?`, id);
      this.unindex("people", id);
      this.sql.exec(`DELETE FROM people WHERE id = ?`, id);
      this.event("erased", "people", id, actor.id, { activities_deleted: deleted, activities_redacted: redacted });
    });
    this.broadcast({ type: "change", object_type: "people", id, op: "delete", actor_id: actor.id });
    return { raw_keys, activity_ids, redacted_activity_ids, deleted, redacted };
  }

  /** Page of activity ids (for purging vectors when a workspace is deleted). */
  async activityIdPage(after: string | null, limit = 1000): Promise<string[]> {
    return this.sql.exec(`SELECT id FROM activities WHERE id > ? ORDER BY id LIMIT ?`, after ?? "", limit).toArray().map((r) => r.id as string);
  }

  /** Irreversibly delete all of this workspace's data and disconnect everyone. */
  async wipe(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) ws.close(4404, "Workspace deleted");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.wiped = true;
    this.dashboardCache.clear();
  }

  // ---------------------------------------------------------------- export / backup / restore

  /**
   * One page of a table in primary-key order, capped by row count and by
   * serialized size so a page always fits comfortably in one Workflow step.
   */
  async exportPage(table: string, after: SqlStorageValue[] | null, maxRows = 5000, maxBytes = 4_000_000): Promise<{ rows: Row[]; next: SqlStorageValue[] | null }> {
    const pk = EXPORT_TABLES[table];
    if (!pk) throw new AppError("bad_request", "Unknown table");
    const cols = pk.join(", ");
    const where = after ? `WHERE (${cols}) > (${pk.map(() => "?").join(", ")})` : "";
    const cursor = this.sql.exec(`SELECT * FROM ${table} ${where} ORDER BY ${cols}`, ...(after ?? []));
    const rows: Row[] = [];
    let bytes = 0;
    for (const r of cursor) {
      rows.push(r);
      bytes += JSON.stringify(r).length;
      if (rows.length >= maxRows || bytes >= maxBytes) break;
    }
    const last = rows[rows.length - 1];
    const full = rows.length >= maxRows || bytes >= maxBytes;
    return { rows, next: full && last ? pk.map((c) => last[c]) : null };
  }

  /** Column names of an exportable table (for a CSV header when the table is empty). */
  async tableColumns(table: string): Promise<string[]> {
    if (!EXPORT_TABLES[table]) throw new AppError("bad_request", "Unknown table");
    return this.sql.exec(`SELECT name FROM pragma_table_info(?)`, table).toArray().map((r) => r.name as string);
  }

  /** Change feed for warehouses: every event after a sequence number, oldest first. */
  async changesSince(after: number, limit: number, includeSecurityEvents = true): Promise<{ items: Values[]; next_after: number; has_more: boolean }> {
    const securityFilter = includeSecurityEvents
      ? ""
      : ` AND type NOT IN (${SECURITY_EVENT_TYPES.map(() => "?").join(",")}) AND object_type NOT IN ('webhooks', 'automations')`;
    const args: SqlStorageValue[] = includeSecurityEvents ? [after, limit + 1] : [after, ...SECURITY_EVENT_TYPES, limit + 1];
    const rows = this.rows(
      `SELECT seq, type, object_type, object_id, actor_id, data AS changes, at FROM events WHERE seq > ?${securityFilter} ORDER BY seq LIMIT ?`,
      ...args,
    ).map((r) => ({ ...r, changes: typeof r.changes === "string" ? JSON.parse(r.changes) : r.changes }) as Values);
    const items = rows.slice(0, limit);
    return { items, next_after: items.length ? (items[items.length - 1].seq as number) : after, has_more: rows.length > limit };
  }

  /** Insert raw rows from a backup into this (new, empty) workspace. Columns are checked against the schema. */
  async restoreRows(table: string, rows: Values[], sourceWorkspaceId?: string): Promise<{ rows: number; copies: [string, string][] }> {
    if (!EXPORT_TABLES[table]) throw new AppError("bad_request", "Unknown table");
    const known = new Set(this.sql.exec(`SELECT name FROM pragma_table_info(?)`, table).toArray().map((r) => r.name as string));
    let n = 0;
    this.dashboardCache.clear();
    // Stored files (attachments, original emails) belong to the source workspace: the restored rows
    // point at copies under this workspace, which the caller makes. Anything else is dropped.
    const wid = this.workspaceId();
    const copies: [string, string][] = [];
    const rekey = (key: unknown, kind: "attachments" | "emails"): string | null => {
      if (typeof key !== "string" || !wid || !sourceWorkspaceId) return null;
      const [k, from, rest] = key.split("/", 3);
      if (k !== kind || from !== sourceWorkspaceId || !rest || rest.includes("/") || key.includes("..")) return null;
      const to = `${kind}/${wid}/${rest}`;
      copies.push([key, to]);
      return to;
    };
    this.ctx.storage.transactionSync(() => {
      for (const r of rows) {
        // Settings and counters come along; the workspace's own id never does.
        if (table === "meta" && r.key === "workspace_id") continue;
        // Rendered PDFs belong to the source workspace's storage: render fresh copies instead.
        if (table === "quotes") Object.assign(r, { pdf_key: null, pdf_version: null });
        if (table === "attachments") {
          r.r2_key = rekey(r.r2_key, "attachments");
          if (!r.r2_key) continue;
        }
        if (table === "activities" && r.metadata) {
          const meta = (typeof r.metadata === "string" ? JSON.parse(r.metadata) : r.metadata) as Values;
          if (meta && typeof meta === "object" && meta.raw_key) r.metadata = { ...meta, raw_key: rekey(meta.raw_key, "emails") };
        }
        const cols = Object.keys(r).filter((c) => known.has(c));
        if (!cols.length) continue;
        const values = cols.map((c) => {
          const v = r[c];
          // Restored history must never be re-dispatched to webhooks or automations.
          if (table === "events" && c === "dispatched") return 1;
          return v !== null && typeof v === "object" ? JSON.stringify(v) : (v as SqlStorageValue);
        });
        this.sql.exec(`INSERT OR REPLACE INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...values);
        n++;
      }
    });
    return { rows: n, copies };
  }

  /** Rebuild the full-text index one page at a time (after a restore). Returns the next cursor. */
  async rebuildSearchPage(table: "people" | "companies" | "deals" | "tasks" | "records" | "activities", afterId: string | null, limit = 2000): Promise<string | null> {
    if (table === "people" && afterId === null) {
      this.sql.exec(`DELETE FROM search`);
      this.sql.exec(`DELETE FROM search_keys`);
    }
    const filter = table === "activities" ? "AND type <> 'system'" : "";
    const ids = this.sql
      .exec(`SELECT id FROM ${table} WHERE deleted_at IS NULL ${filter} AND id > ? ORDER BY id LIMIT ?`, afterId ?? "", limit)
      .toArray()
      .map((r) => r.id as string);
    this.ctx.storage.transactionSync(() => ids.forEach((id) => this.index(table, id)));
    return ids.length === limit ? ids[ids.length - 1] : null;
  }

  async startJob(id: string, kind: "export" | "backup" | "restore", prefix: string, actorId: string | null): Promise<void> {
    this.sql.exec(
      `INSERT OR IGNORE INTO exports (id, kind, status, r2_prefix, created_by, created_at) VALUES (?, ?, 'running', ?, ?, ?)`,
      id, kind, prefix, actorId, Date.now(),
    );
  }

  async finishJob(id: string, result: { ok: boolean; rows?: number; bytes?: number; error?: string }): Promise<void> {
    this.sql.exec(
      `UPDATE exports SET status = ?, rows = ?, bytes = ?, error = ?, finished_at = ? WHERE id = ?`,
      result.ok ? "done" : "failed", result.rows ?? 0, result.bytes ?? 0, result.error ?? null, Date.now(), id,
    );
    this.broadcast({ type: "change", object_type: "activities", id: null, op: "update", actor_id: null });
  }

  async listJobs(kind?: string): Promise<Values[]> {
    return kind
      ? this.rows(`SELECT * FROM exports WHERE kind = ? ORDER BY created_at DESC LIMIT 50`, kind)
      : this.rows(`SELECT * FROM exports ORDER BY created_at DESC LIMIT 50`);
  }

  /**
   * Jobs of a kind created before `before` (for retention clean-up). The newest `keep` successful
   * ones are never returned: if backups have been failing, old good ones must not be deleted.
   */
  async expiredJobs(kind: string, before: number, keep = 0): Promise<Values[]> {
    return this.rows(
      `SELECT id, r2_prefix FROM exports WHERE kind = ? AND created_at < ?
         AND id NOT IN (SELECT id FROM exports WHERE kind = ? AND status = 'done' ORDER BY created_at DESC LIMIT ?)`,
      kind,
      before,
      kind,
      keep,
    );
  }

  /** Keep erasure clean-up that the queue gave up on, so the nightly run can try again. */
  async savePendingPurge(r2Keys: string[], vectorIds: string[]): Promise<void> {
    this.sql.exec(`INSERT INTO pending_purges (id, r2_keys, vector_ids, created_at) VALUES (?, ?, ?, ?)`, ulid(), JSON.stringify(r2Keys), JSON.stringify(vectorIds), Date.now());
  }

  /** Take every pending clean-up (they're re-queued; if they fail again they come back here). */
  async takePendingPurges(): Promise<{ r2_keys: string[]; vector_ids: string[]; created_at: number; requeued: number }[]> {
    const rows = this.sql.exec(`SELECT * FROM pending_purges ORDER BY created_at LIMIT 200`).toArray();
    for (const r of rows) this.sql.exec(`DELETE FROM pending_purges WHERE id = ?`, r.id);
    return rows.map((r) => ({ r2_keys: JSON.parse(r.r2_keys as string), vector_ids: JSON.parse(r.vector_ids as string), created_at: Number(r.created_at), requeued: Number(r.requeued) }));
  }

  /** When the last job of a kind finished successfully, and when the workspace was created (for backup health). */
  async jobHealth(kind: string): Promise<{ last_ok: number | null; created_at: number | null }> {
    const ok = this.sql.exec(`SELECT max(finished_at) AS t FROM exports WHERE kind = ? AND status = 'done'`, kind).one().t as number | null;
    const created = this.sql.exec(`SELECT value FROM meta WHERE key = 'created_at'`).toArray()[0]?.value;
    const first = this.sql.exec(`SELECT min(created_at) AS t FROM exports WHERE kind = ?`, kind).one().t as number | null;
    return { last_ok: ok, created_at: created ? Number(created) : first };
  }

  async deleteJob(id: string): Promise<void> {
    this.sql.exec(`DELETE FROM exports WHERE id = ?`, id);
  }

  async getJob(id: string): Promise<Values | null> {
    return this.rows(`SELECT * FROM exports WHERE id = ?`, id)[0] ?? null;
  }

  // ---------------------------------------------------------------- writes

  async create(type: ObjectType, input: Values, actor: Actor, viewer?: ViewerScope): Promise<Values> {
    let notifyAssignee: { userId: string; title: string } | null = null;
    const id = this.ctx.storage.transactionSync(() => {
      let data = input;
      if ((type === "people" || type === "deals") && !data.owner_id) {
        const ctx: Record<string, unknown> = { ...data };
        if (type === "people" && typeof data.email === "string" && data.email.includes("@")) {
          ctx.domain = data.email.split("@")[1];
        }
        const routed = this.pickRoutedOwner(type, ctx);
        if (routed) data = { ...data, owner_id: routed };
      }
      if (this.getVisibilityModeSync() === "owner_only") {
        if (type === "tasks" && !data.assignee_id) data = { ...data, assignee_id: actor.id };
        else if (type !== "tasks" && !data.owner_id) data = { ...data, owner_id: actor.id };
      }
      const newId = this.insertRecord(type, data, actor, viewer);
      if (type === "tasks" && typeof data.assignee_id === "string" && data.assignee_id && data.assignee_id !== actor.id) {
        notifyAssignee = { userId: data.assignee_id, title: String(data.title ?? "New task") };
      }
      return newId;
    });
    if (notifyAssignee) {
      const target = notifyAssignee as { userId: string; title: string };
      const wid = this.workspaceId();
      await this.createNotification({
        user_id: target.userId,
        type: "task_assigned",
        title: "Task assigned to you",
        body: target.title.slice(0, 200),
        link: wid ? `/w/${wid}/tasks` : null,
      });
    }
    this.broadcast({ type: "change", object_type: type, id, op: "create", actor_id: actor.id });
    return this.getAfterWrite(type, id, viewer);
  }

  async update(type: ObjectType, id: string, patch: Values, actor: Actor, expectedVersion?: number, viewer?: ViewerScope): Promise<Values> {
    let notifyAssignee: { userId: string; title: string } | null = null;
    this.ctx.storage.transactionSync(() => {
      const current = this.sql.exec(`SELECT * FROM ${type} WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0];
      if (!current) throw new AppError("not_found", "Record not found");
      this.assertVisibleTo(type, current, viewer);
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new AppError("conflict", "This record was changed by someone else. Reload to see the latest version.");
      }
      const values = this.prepareValues(type, patch, current, viewer);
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
      if (
        type === "tasks" &&
        typeof values.assignee_id === "string" &&
        values.assignee_id &&
        values.assignee_id !== current.assignee_id &&
        values.assignee_id !== actor.id
      ) {
        notifyAssignee = { userId: values.assignee_id, title: String(values.title ?? current.title ?? "Task") };
      }
      if (type === "tasks" && current.done_at == null && values.done_at != null) {
        const rec = (values.recurrence !== undefined ? values.recurrence : current.recurrence) as string | null;
        if (rec) {
          const baseDue = typeof (values.due_at ?? current.due_at) === "number" ? Number(values.due_at ?? current.due_at) : now;
          const nextDue = nextRecurrenceTime(baseDue, rec);
          this.insertRecord(
            "tasks",
            {
              title: (values.title ?? current.title) as string,
              notes: (values.notes !== undefined ? values.notes : current.notes) as string | null,
              due_at: nextDue,
              recurrence: rec,
              assignee_id: (values.assignee_id !== undefined ? values.assignee_id : current.assignee_id) as string | null,
              related_type: (values.related_type !== undefined ? values.related_type : current.related_type) as string | null,
              related_id: (values.related_id !== undefined ? values.related_id : current.related_id) as string | null,
            },
            actor,
          );
        }
      }
      this.index(type, id);
    });
    if (notifyAssignee) {
      const target = notifyAssignee as { userId: string; title: string };
      const wid = this.workspaceId();
      await this.createNotification({
        user_id: target.userId,
        type: "task_assigned",
        title: "Task assigned to you",
        body: target.title.slice(0, 200),
        link: wid ? `/w/${wid}/tasks` : null,
      });
    }
    this.broadcast({ type: "change", object_type: type, id, op: "update", actor_id: actor.id });
    return this.getAfterWrite(type, id, viewer);
  }

  /**
   * The record as the writer may now see it: related lists filtered to what they can see. If the
   * edit handed the record to someone else (owner-only mode), just the record, without related lists.
   */
  private getAfterWrite(type: ObjectType, id: string, viewer?: ViewerScope): Promise<Values & { related: Values }> | (Values & { related: Values }) {
    const row = this.sql.exec(`${SELECT[type]} WHERE t.id = ?`, id).toArray()[0];
    if (row && this.isOwnerOnly(viewer) && (type === "tasks" ? row.assignee_id : row.owner_id) !== viewer!.userId) {
      return { ...parseRow(row), related: {} };
    }
    return this.get(type, id, viewer);
  }

  async remove(type: ObjectType, id: string, actor: Actor, viewer?: ViewerScope): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      const current = this.sql.exec(`SELECT * FROM ${type} WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0];
      if (!current) throw new AppError("not_found", "Record not found");
      this.assertVisibleTo(type, current, viewer);
      const now = Date.now();
      this.sql.exec(`UPDATE ${type} SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ? AND deleted_at IS NULL`, now, now, id);
      // Its tasks go to the trash with it (same timestamp), so they leave Today, the digest and the
      // calendar feed, and restoring the record brings exactly those tasks back.
      if (type !== "tasks") {
        this.sql.exec(
          `UPDATE tasks SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE related_type = ? AND related_id = ? AND deleted_at IS NULL`,
          now,
          now,
          type,
          id,
        );
      }
      this.event("deleted", type, id, actor.id);
      this.unindex(type, id);
    });
    this.broadcast({ type: "change", object_type: type, id, op: "delete", actor_id: actor.id });
  }

  async restore(type: ObjectType, id: string, actor: Actor, viewer?: ViewerScope): Promise<Values> {
    this.ctx.storage.transactionSync(() => {
      const row = this.sql.exec(`SELECT * FROM ${type} WHERE id = ? AND deleted_at IS NOT NULL`, id).toArray()[0];
      if (!row) throw new AppError("not_found", "Nothing to restore");
      this.assertVisibleTo(type, row, viewer);
      this.assertUnique(type, row, id);
      this.sql.exec(`UPDATE ${type} SET deleted_at = NULL, updated_at = ?, version = version + 1 WHERE id = ?`, Date.now(), id);
      if (type !== "tasks") {
        this.sql.exec(
          `UPDATE tasks SET deleted_at = NULL, updated_at = ?, version = version + 1 WHERE related_type = ? AND related_id = ? AND deleted_at = ?`,
          Date.now(),
          type,
          id,
          row.deleted_at,
        );
      }
      this.event("restored", type, id, actor.id);
      this.index(type, id);
    });
    this.broadcast({ type: "change", object_type: type, id, op: "restore", actor_id: actor.id });
    return this.get(type, id, viewer);
  }

  async listDeleted(viewer?: ViewerScope, limit = 100): Promise<TrashItem[]> {
    return listDeletedRecords(this.sql, viewer, limit);
  }

  /** Permanently delete a single trashed record (admin-only at route layer). */
  async permanentlyDelete(type: ObjectType, id: string, actor: Actor): Promise<TrashPurgeResult> {
    const res = this.ctx.storage.transactionSync(() => {
      const purged = purgeOneDeletedRecord(this.sql, type, id, (t, oid) => this.unindex(t, oid));
      this.event("permanently_deleted", type, id, actor.id);
      return purged;
    });
    this.broadcast({ type: "change", object_type: type, id, op: "delete", actor_id: actor.id });
    return { deleted: 1, ...res };
  }

  /** Permanently delete everything currently in Trash (admin-only at route layer). */
  async emptyTrash(actor: Actor): Promise<TrashPurgeResult> {
    const res = this.purgeTrashInBatches(null);
    if (res.deleted > 0 || res.activity_ids.length > 0) {
      this.ctx.storage.transactionSync(() => this.event("trash_emptied", "workspace", null, actor.id, { deleted: res.deleted }));
    }
    if (res.deleted > 0) this.broadcast({ type: "change", object_type: "records", id: null, op: "delete", actor_id: actor.id });
    return res;
  }

  /** Nightly purge of trashed items older than 30 days. */
  async purgeExpiredTrash(now = Date.now()): Promise<TrashPurgeResult> {
    return this.purgeTrashInBatches(trashRetentionCutoff(now));
  }

  /**
   * Purge in batches of a few hundred rows, each in its own transaction: one huge transaction
   * (after a bulk delete of thousands of records) can run past the CPU limit and roll back, every night.
   */
  private purgeTrashInBatches(cutoff: number | null): TrashPurgeResult {
    const total: TrashPurgeResult = { deleted: 0, r2_keys: [], activity_ids: [] };
    for (let i = 0; i < 1000; i++) {
      const batch = this.ctx.storage.transactionSync(() => purgeTrashRecords(this.sql, cutoff, (t, oid) => this.unindex(t, oid)));
      total.deleted += batch.deleted;
      total.r2_keys.push(...batch.r2_keys);
      total.activity_ids.push(...batch.activity_ids);
      if (!batch.more) break;
    }
    return total;
  }

  async addNote(
    input: {
      target_type: "people" | "companies" | "deals" | "records";
      target_id: string;
      body: string;
      type: "note" | "call" | "meeting";
      occurred_at?: number;
      client_id?: string;
    },
    actor: Actor,
    viewer?: ViewerScope,
  ): Promise<Values> {
    // The same note sent twice (an offline edit replayed after a reload) is only added once.
    if (input.client_id) {
      const existing = this.sql.exec(`SELECT * FROM activities WHERE source = 'app' AND external_id = ?`, `${actor.id}:${input.client_id}`).toArray()[0];
      if (existing) return parseRow(existing);
    }
    const id = this.ctx.storage.transactionSync(() => {
      const target = assertRecordVisibleTo(this.sql, input.target_type, input.target_id, viewer);
      const links: [string, string][] = [[input.target_type, input.target_id]];
      // Roll notes up to the account so the company timeline is complete.
      if (input.target_type !== "companies" && target.company_id) links.push(["companies", target.company_id as string]);
      return this.insertActivity(
        { type: input.type, body: input.body, occurred_at: input.occurred_at, actor_id: actor.id, ...(input.client_id ? { source: "app", external_id: `${actor.id}:${input.client_id}` } : {}) },
        links,
      );
    });
    this.broadcast({ type: "change", object_type: "activities", id, op: "create", actor_id: actor.id });
    return parseRow(this.sql.exec(`SELECT * FROM activities WHERE id = ?`, id).one());
  }

  /** Read one activity along with its linked records (respecting visibility). */
  async getActivity(
    id: string,
    viewer?: ViewerScope,
  ): Promise<Values & { links: { object_type: string; object_id: string }[] }> {
    const current = assertActivityVisibleTo(this.sql, id, viewer);
    const links = this.sql
      .exec(`SELECT object_type, object_id FROM activity_links WHERE activity_id = ?`, id)
      .toArray()
      .map((l) => ({ object_type: l.object_type as string, object_id: l.object_id as string }));
    return { ...parseRow(current), links };
  }

  async updateActivity(id: string, patch: { body?: string; pinned?: boolean }, actor: Actor, viewer?: ViewerScope): Promise<Values> {
    this.ctx.storage.transactionSync(() => {
      const current = assertActivityVisibleTo(this.sql, id, viewer);
      if (current.type === "system") throw new AppError("validation", "System events cannot be modified");
      if (patch.body !== undefined && current.type === "email") {
        throw new AppError("validation", "Logged emails cannot be edited");
      }
      const sets: string[] = [];
      const args: SqlStorageValue[] = [];
      if (patch.body !== undefined) {
        sets.push("body = ?", "updated_at = ?");
        args.push(patch.body, Date.now());
      }
      if (patch.pinned !== undefined) {
        sets.push("pinned = ?");
        args.push(patch.pinned ? 1 : 0);
      }
      if (sets.length === 0) return;
      args.push(id);
      this.sql.exec(`UPDATE activities SET ${sets.join(", ")} WHERE id = ?`, ...args);
      if (patch.body !== undefined) this.index("activities", id);
      this.event("updated", "activities", id, actor.id, {
        ...(patch.body !== undefined ? { edited: true } : {}),
        ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
      });
    });
    this.broadcast({ type: "change", object_type: "activities", id, op: "update", actor_id: actor.id });
    return parseRow(this.sql.exec(`SELECT * FROM activities WHERE id = ?`, id).one());
  }

  async deleteActivity(id: string, actor: Actor, viewer?: ViewerScope): Promise<void> {
    const current = assertActivityVisibleTo(this.sql, id, viewer);
    if (current.type === "system") throw new AppError("not_found", "Activity not found");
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

      const direction = fromMember && mail.forwarded.length === 0 ? "outbound" : "inbound";
      if (direction === "inbound") {
        const now = Date.now();
        for (const [t, pid] of links.values()) {
          if (t === "people") {
            this.sql.exec(`UPDATE sequence_enrollments SET status = 'replied', next_run_at = NULL, updated_at = ? WHERE person_id = ? AND status = 'active'`, now, pid);
          }
        }
      }
      return this.insertActivity(
        {
          type: "email",
          subject: mail.subject.slice(0, 500),
          body: mail.text.slice(0, 50_000),
          direction,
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
  /**
   * CSV import. People are matched to existing ones by email, companies by domain or else exact
   * name, so importing the same list again doesn't make duplicates. On a match, `onMatch` decides:
   * "fill" blank fields (the default), "overwrite" with the file's non-empty values, or "skip".
   */
  async importRows(
    type: "people" | "companies" | "records",
    rows: { index: number; data: Values; company_name?: string | null }[],
    actor: Actor,
    onMatch: "fill" | "overwrite" | "skip" = "fill",
    viewer?: ViewerScope,
  ): Promise<{ created: number; updated: number; skipped: { index: number; reason: string }[] }> {
    const skipped: { index: number; reason: string }[] = [];
    let created = 0;
    let updated = 0;
    // Members in owner-only workspaces may only touch their own records, and only give a row to themselves.
    const scoped = this.isOwnerOnly(viewer);
    this.ctx.storage.transactionSync(() => {
      for (const row of rows) {
        try {
          const data = { ...row.data };
          if (scoped && data.owner_id !== undefined && data.owner_id !== viewer!.userId) delete data.owner_id;
          if (type === "records" && data.custom) data.custom = this.coerceCustom(data.object_id as string, data.custom as Values);
          const match = type === "records" ? null : this.findImportMatch(type, data);
          if (match) {
            // A match the viewer can't see is reported like any other duplicate, and left alone.
            if (onMatch === "skip" || (scoped && match.owner_id !== viewer!.userId)) {
              skipped.push({ index: row.index, reason: "Already in the CRM" });
              continue;
            }
            if (type === "people" && row.company_name && !data.company_id && (onMatch === "overwrite" || !match.company_id)) {
              data.company_id = this.findOrCreateCompanyByName(row.company_name, actor);
            }
            if (this.mergeImported(type as "people" | "companies", match, data, onMatch, actor)) updated++;
            continue;
          }
          if ((type === "people" || type === "records") && row.company_name && !data.company_id) {
            data.company_id = this.findOrCreateCompanyByName(row.company_name, actor);
          }
          this.insertRecord(type, data, actor);
          created++;
        } catch (err) {
          skipped.push({ index: row.index, reason: err instanceof AppError ? err.detail : "Invalid row" });
        }
      }
    });
    if (created > 0 || updated > 0) this.broadcast({ type: "change", object_type: type, id: null, op: "create", actor_id: actor.id });
    return { created, updated, skipped };
  }

  /** The existing record an imported row refers to: a person by email; a company by domain, else exact name. */
  private findImportMatch(type: "people" | "companies", data: Values): Row | null {
    if (type === "people") {
      // Addresses are stored in lowercase, so a plain comparison can use the people_email index.
      const email = typeof data.email === "string" ? data.email.trim().toLowerCase() : "";
      return email ? (this.sql.exec(`SELECT * FROM people WHERE email = ? AND deleted_at IS NULL LIMIT 1`, email).toArray()[0] ?? null) : null;
    }
    const domain = typeof data.domain === "string" ? data.domain.trim().toLowerCase() : "";
    if (domain) {
      const byDomain = this.sql.exec(`SELECT * FROM companies WHERE domain = ? AND deleted_at IS NULL LIMIT 1`, domain).toArray()[0];
      if (byDomain) return byDomain;
    }
    const name = typeof data.name === "string" ? data.name.trim() : "";
    // Only an exact (case-insensitive) name, and only when that company has no other domain.
    return name
      ? (this.sql.exec(`SELECT * FROM companies WHERE lower(name) = lower(?) AND deleted_at IS NULL AND (domain IS NULL OR ? = '' OR domain = ?) LIMIT 1`, name, domain, domain).toArray()[0] ?? null)
      : null;
  }

  /** Apply an imported row to its match. Returns whether anything changed. */
  private mergeImported(type: "people" | "companies", current: Row, data: Values, onMatch: "fill" | "overwrite", actor: Actor): boolean {
    const patch: Values = {};
    const blank = (v: unknown) => v === null || v === undefined || v === "";
    for (const [k, v] of Object.entries(data)) {
      if (k === "custom" || blank(v)) continue;
      if (onMatch === "overwrite" ? current[k] !== v : blank(current[k])) patch[k] = v;
    }
    if (data.custom && typeof data.custom === "object") {
      const existing = JSON.parse((current.custom as string) || "{}") as Values;
      const merged = { ...existing };
      let changed = false;
      for (const [k, v] of Object.entries(data.custom as Values)) {
        if (blank(v) || (onMatch === "fill" && !blank(existing[k])) || existing[k] === v) continue;
        merged[k] = v;
        changed = true;
      }
      if (changed) patch.custom = merged;
    }
    const values = this.prepareValues(type, patch, current);
    if (!Object.keys(values).length) return false;
    this.sql.exec(
      `UPDATE ${type} SET ${Object.keys(values).map((k) => `${k} = ?`).join(", ")}, updated_at = ?, version = version + 1 WHERE id = ?`,
      ...(Object.values(values) as SqlStorageValue[]),
      Date.now(),
      current.id,
    );
    this.event("updated", type, current.id as string, actor.id, Object.fromEntries(Object.keys(values).map((k) => [k, { from: current[k], to: values[k] }])));
    this.index(type, current.id as string);
    return true;
  }

  // ---------------------------------------------------------------- import from other CRMs

  /**
   * Import one batch of records exported from another CRM. Records are linked
   * through the source's own ids (kept in import_map), so batches can arrive
   * in any size and re-running an import updates instead of duplicating.
   */
  async importBatch(
    source: string,
    kind: "companies" | "people" | "deals" | "notes" | "tasks",
    rows: Values[],
    actor: Actor,
    viewer?: ViewerScope,
  ): Promise<{ created: number; updated: number; skipped: { index: number; reason: string }[] }> {
    let created = 0;
    let updated = 0;
    const skipped: { index: number; reason: string }[] = [];
    // Members in owner-only workspaces can't update, or attach notes and tasks to, records they can't see.
    const scoped = this.isOwnerOnly(viewer);
    const visible = (type: string, id: string | null) => {
      if (!id || !scoped) return id;
      const col = type === "tasks" ? "assignee_id" : "owner_id";
      return this.sql.exec(`SELECT 1 FROM ${type} WHERE id = ? AND ${col} = ?`, id, viewer!.userId).toArray().length ? id : null;
    };
    const unseen = () => new AppError("forbidden", "Already in the CRM, assigned to someone else");
    const mapGet = (type: string, ext: unknown) =>
      ext == null || ext === ""
        ? null
        : ((this.sql.exec(`SELECT object_id FROM import_map WHERE source = ? AND object_type = ? AND external_id = ?`, source, type, String(ext)).toArray()[0]?.object_id as string) ?? null);
    const mapSet = (type: string, ext: unknown, id: string) => {
      if (ext != null && ext !== "") this.sql.exec(`INSERT OR REPLACE INTO import_map (source, object_type, external_id, object_id) VALUES (?, ?, ?, ?)`, source, type, String(ext), id);
    };
    const alive = (type: string, id: string | null) =>
      id && this.sql.exec(`SELECT 1 FROM ${type} WHERE id = ? AND deleted_at IS NULL`, id).toArray().length ? id : null;
    const companyFor = (r: Values) =>
      alive("companies", mapGet("companies", r.company_ext_id)) ??
      (typeof r.company_name === "string" && r.company_name.trim() ? this.findOrCreateCompanyByName(r.company_name, actor) : null);
    const personFor = (r: Values) => {
      const byExt = alive("people", mapGet("people", r.person_ext_id));
      if (byExt) return byExt;
      if (typeof r.person_name === "string" && r.person_name.trim()) {
        const [first, ...rest] = r.person_name.trim().split(/\s+/);
        return (this.sql
          // The full-name term matches the people_name index; the other two keep the match exact.
          .exec(
            `SELECT id FROM people WHERE deleted_at IS NULL AND lower(first_name || ' ' || coalesce(last_name, '')) = lower(?)
             AND lower(first_name) = lower(?) AND lower(coalesce(last_name, '')) = lower(?) LIMIT 1`,
            `${first} ${rest.join(" ")}`,
            first,
            rest.join(" "),
          )
          .toArray()[0]?.id as string) ?? null;
      }
      return null;
    };

    this.ctx.storage.transactionSync(() => {
      rows.forEach((r, index) => {
        try {
          if (kind === "companies") {
            let id = alive("companies", mapGet("companies", r.ext_id));
            if (!id && r.domain) id = (this.sql.exec(`SELECT id FROM companies WHERE domain = ? AND deleted_at IS NULL`, r.domain as string).toArray()[0]?.id as string) ?? null;
            if (!id) id = (this.sql.exec(`SELECT id FROM companies WHERE lower(name) = lower(?) AND deleted_at IS NULL LIMIT 1`, r.name as string).toArray()[0]?.id as string) ?? null;
            const data = { name: r.name, domain: r.domain ?? undefined, industry: r.industry ?? undefined, size: r.size ?? undefined, description: r.description ?? undefined };
            if (id && !visible("companies", id)) throw unseen();
            if (id) {
              this.fillEmpty("companies", id, data, actor);
              updated++;
            } else {
              id = this.insertRecord("companies", data, actor);
              created++;
            }
            mapSet("companies", r.ext_id, id);
          } else if (kind === "people") {
            let id = alive("people", mapGet("people", r.ext_id));
            if (!id && r.email) id = (this.sql.exec(`SELECT id FROM people WHERE email = ? AND deleted_at IS NULL`, r.email as string).toArray()[0]?.id as string) ?? null;
            if (id && !visible("people", id)) throw unseen();
            const data = { first_name: r.first_name, last_name: r.last_name ?? undefined, email: r.email ?? undefined, phone: r.phone ?? undefined, title: r.title ?? undefined, company_id: companyFor(r) ?? undefined };
            if (id) {
              this.fillEmpty("people", id, data, actor);
              updated++;
            } else {
              id = this.insertRecord("people", data, actor);
              created++;
            }
            mapSet("people", r.ext_id, id);
          } else if (kind === "deals") {
            const { pipeline_id, stage_id } = this.resolveStage((r.pipeline as string) || null, (r.stage as string) || null, (r.status as string) || "open");
            const data: Values = {
              name: r.name,
              pipeline_id,
              stage_id,
              amount_minor: r.amount_minor ?? undefined,
              currency: r.currency ?? undefined,
              close_date: r.close_date ?? undefined,
              company_id: companyFor(r) ?? undefined,
              person_id: personFor(r) ?? undefined,
            };
            let id = alive("deals", mapGet("deals", r.ext_id));
            if (id && !visible("deals", id)) throw unseen();
            if (id) {
              const cur = this.sql.exec(`SELECT * FROM deals WHERE id = ?`, id).one();
              const values = this.prepareValues("deals", data, cur as never);
              const sets = Object.keys(values);
              if (sets.length) {
                const now = Date.now();
                this.sql.exec(`UPDATE deals SET ${sets.map((k) => `${k} = ?`).join(", ")}, updated_at = ?, version = version + 1 WHERE id = ?`, ...(Object.values(values) as SqlStorageValue[]), now, id);
                if (values.stage_id && values.stage_id !== cur.stage_id) {
                  this.onStageChange(id, cur.stage_id as string, values.stage_id as string, actor.id, now);
                }
                const diff: Values = {};
                for (const k of sets) if (cur[k] !== values[k]) diff[k] = { from: cur[k], to: values[k] };
                if (Object.keys(diff).length) this.event("updated", "deals", id, actor.id, diff);
              }
              this.index("deals", id);
              updated++;
            } else {
              id = this.insertRecord("deals", data, actor);
              if (r.status === "won" || r.status === "lost") this.sql.exec(`UPDATE deals SET closed_at = ? WHERE id = ?`, (r.closed_at as number) ?? Date.now(), id);
              created++;
            }
            mapSet("deals", r.ext_id, id);
          } else if (kind === "notes" || kind === "tasks") {
            // Salesforce-style parent ids don't say which object they point at: try each.
            const types = r.target_type ? [r.target_type as string] : ["deals", "people", "companies"];
            let target: [string, string] | null = null;
            for (const t of types) {
              const id = visible(t, alive(t, mapGet(t, r.target_ext_id)));
              if (id) {
                target = [t, id];
                break;
              }
            }
            if (kind === "notes") {
              if (!target) throw new AppError("validation", "Linked record wasn't imported");
              const ext = r.ext_id ? `${source}:${r.ext_id}` : null;
              if (ext && this.sql.exec(`SELECT 1 FROM activities WHERE source = 'import' AND external_id = ?`, ext).toArray().length) {
                updated++;
                return;
              }
              const links: [string, string][] = [target];
              // Roll the note up to the account. Companies have no company_id column, so only ask for people and deals.
              const parent = target[0] === "companies" ? null : this.sql.exec(`SELECT company_id FROM ${target[0]} WHERE id = ?`, target[1]).toArray()[0];
              if (parent?.company_id) links.push(["companies", parent.company_id as string]);
              this.insertActivity(
                { type: (r.kind as string) ?? "note", subject: (r.subject as string) ?? null, body: r.body as string, occurred_at: (r.occurred_at as number) ?? Date.now(), actor_id: actor.id, source: "import", external_id: ext },
                links,
              );
              created++;
            } else {
              const ext = mapGet("tasks", r.ext_id);
              if (alive("tasks", ext)) {
                updated++;
                return;
              }
              const id = this.insertRecord(
                "tasks",
                { title: r.title, notes: r.notes ?? undefined, due_at: r.due_at ?? null, done: r.done === true, related_type: target?.[0] ?? null, related_id: target?.[1] ?? null },
                actor,
              );
              mapSet("tasks", r.ext_id, id);
              created++;
            }
          }
        } catch (err) {
          skipped.push({ index, reason: err instanceof AppError ? err.detail : "Invalid row" });
        }
      });
    });
    if (created || updated) this.broadcast({ type: "change", object_type: kind === "notes" ? "activities" : kind, id: null, op: "create", actor_id: actor.id });
    return { created, updated, skipped };
  }

  /** On re-import, only fill fields that are still empty: never overwrite edits made in this CRM. */
  private fillEmpty(type: "companies" | "people", id: string, data: Values, actor: Actor) {
    const cur = this.sql.exec(`SELECT * FROM ${type} WHERE id = ?`, id).one();
    const patch: Values = {};
    for (const [k, v] of Object.entries(data)) if (v != null && v !== "" && (cur[k] == null || cur[k] === "")) patch[k] = v;
    if (!Object.keys(patch).length) return;
    const values = this.prepareValues(type, patch, cur);
    const keys = Object.keys(values);
    if (!keys.length) return;
    this.sql.exec(`UPDATE ${type} SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ?, version = version + 1 WHERE id = ?`, ...(Object.values(values) as SqlStorageValue[]), Date.now(), id);
    this.index(type, id);
    const diff: Values = {};
    for (const k of keys) diff[k] = { from: cur[k] ?? null, to: values[k] };
    this.event("updated", type, id, actor.id, diff);
  }

  /**
   * Find (or create) the pipeline and stage for an imported deal. Stages are
   * matched by name; unknown open stages are added before Won/Lost.
   */
  private resolveStage(pipelineName: string | null, stageName: string | null, status: string): { pipeline_id: string; stage_id: string } {
    let pipeline = pipelineName
      ? (this.sql.exec(`SELECT id FROM pipelines WHERE lower(name) = lower(?)`, pipelineName).toArray()[0]?.id as string | undefined)
      : (this.sql.exec(`SELECT id FROM pipelines ORDER BY position LIMIT 1`).toArray()[0]?.id as string | undefined);
    if (!pipeline) {
      pipeline = this.insertPipeline(pipelineName ?? "Sales", [
        { name: "Won", probability: 100, kind: "won" },
        { name: "Lost", probability: 0, kind: "lost" },
      ]);
    }
    const kind = status === "won" ? "won" : status === "lost" ? "lost" : "open";
    if (stageName) {
      const byName = this.sql.exec(`SELECT id, kind FROM stages WHERE pipeline_id = ? AND lower(name) = lower(?)`, pipeline, stageName).toArray()[0];
      if (byName && (kind === "open" || byName.kind === kind)) return { pipeline_id: pipeline, stage_id: byName.id as string };
    }
    if (kind !== "open") {
      const terminal = this.sql.exec(`SELECT id FROM stages WHERE pipeline_id = ? AND kind = ? ORDER BY position LIMIT 1`, pipeline, kind).toArray()[0];
      if (terminal) return { pipeline_id: pipeline, stage_id: terminal.id as string };
    }
    const name = (stageName ?? "").trim().slice(0, 80);
    if (!name) {
      const first = this.sql.exec(`SELECT id FROM stages WHERE pipeline_id = ? AND kind = 'open' ORDER BY position LIMIT 1`, pipeline).toArray()[0];
      if (first) return { pipeline_id: pipeline, stage_id: first.id as string };
    }
    // New open stage: insert before the first closed stage.
    const firstClosed = this.sql.exec(`SELECT min(position) AS p FROM stages WHERE pipeline_id = ? AND kind <> 'open'`, pipeline).one().p as number | null;
    const pos = firstClosed ?? (this.sql.exec(`SELECT coalesce(max(position) + 1, 0) AS p FROM stages WHERE pipeline_id = ?`, pipeline).one().p as number);
    this.sql.exec(`UPDATE stages SET position = position + 1 WHERE pipeline_id = ? AND position >= ?`, pipeline, pos);
    const id = ulid();
    this.sql.exec(`INSERT INTO stages (id, pipeline_id, name, position, probability, kind) VALUES (?, ?, ?, ?, ?, ?)`, id, pipeline, name || "Imported", pos, 25, kind);
    return { pipeline_id: pipeline, stage_id: id };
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
    if (!["people", "companies", "deals"].includes(input.object_type)) this.objectDef(input.object_type);
    if ((this.sql.exec(`SELECT count(*) AS n FROM field_defs WHERE object_type = ?`, input.object_type).one().n as number) >= 100) {
      throw new AppError("validation", "Up to 100 custom fields per object");
    }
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
      const ot = def.object_type as string;
      if (ot === "people" || ot === "companies" || ot === "deals") this.sql.exec(`UPDATE ${ot} SET custom = json_remove(custom, ?) WHERE json_type(custom, ?) IS NOT NULL`, `$.${def.key as string}`, `$.${def.key as string}`);
      else this.sql.exec(`UPDATE records SET custom = json_remove(custom, ?) WHERE object_id = ?`, `$.${def.key as string}`, ot);
      this.event("deleted", "fields", id, actor.id, { key: def.key });
    });
    this.broadcast({ type: "change", object_type: "fields", id, op: "delete", actor_id: actor.id });
  }

  // ---------------------------------------------------------------- outbox, webhooks, automations

  /**
   * Drain undispatched events: fan out webhook deliveries to the queue and run
   * (or schedule) matching automations. At-least-once: if this fails midway the
   * alarm retries, so receivers should dedupe on the event id.
   */
  async alarm(): Promise<void> {
    if (this.wiped) return;
    const wid = this.workspaceId();
    if (!wid) return;
    const pending = this.sql.exec(`SELECT * FROM events WHERE dispatched = 0 ORDER BY seq LIMIT 100`).toArray();
    if (!pending.length) return;
    const hooks = this.rows(`SELECT id, events FROM webhooks WHERE enabled = 1`);
    const autos = this.rows(`SELECT * FROM automations WHERE enabled = 1`);

    const messages: { body: QueueMessage }[] = [];
    const aiJobs = aiEnabled(this.env);
    const immediate: [Values, Row][] = [];
    const delayed: [Values, Row][] = [];
    for (const e of pending) {
      const name = `${e.object_type}.${e.type}`;
      const subscribed = hooks.filter((h) => (h.events as string[]).some((x) => x === "*" || x === name));
      if (subscribed.length) {
        const event = fitWebhookEvent(this.webhookEvent(wid, e, name));
        for (const h of subscribed) {
          messages.push({ body: { kind: "webhook", workspace_id: wid, webhook_id: h.id as string, event } });
        }
      }
      // Look up a company's website when it gets (or changes) its domain.
      if (this.env.ENRICHMENT !== "off" && e.object_type === "companies" && (e.type === "created" || (e.type === "updated" && "domain" in JSON.parse(e.data as string)))) {
        const co = this.sql.exec(`SELECT domain, enriched_at FROM companies WHERE id = ? AND deleted_at IS NULL`, e.object_id).toArray()[0];
        if (co?.domain && !isReservedDomain(co.domain as string) && (e.type === "updated" || !co.enriched_at) && this.takeEnrichBudget()) {
          messages.push({ body: { kind: "enrich", workspace_id: wid, company_id: e.object_id as string } });
        }
      }
      if (e.object_type === "activities" && aiJobs) {
        if (e.type === "created" && JSON.parse(e.data as string).type !== "system") {
          messages.push({ body: { kind: "embed", workspace_id: wid, activity_id: e.object_id as string } });
          // Tasks are suggested from what customers write, not from emails the CRM itself sent (sequence steps, quotes).
          const d = JSON.parse(e.data as string);
          if (d.type === "email" && d.direction !== "outbound") messages.push({ body: { kind: "extract", workspace_id: wid, activity_id: e.object_id as string } });
        } else if (e.type === "deleted") {
          messages.push({ body: { kind: "unembed", workspace_id: wid, activity_id: e.object_id as string } });
        }
      }
      for (const a of autos) {
        // Never act retroactively on things that happened before the automation existed.
        if ((e.at as number) < (a.created_at as number)) continue;
        if (!automationMatches(a.trigger as AutomationTrigger, e)) continue;
        ((a.delay_minutes as number) > 0 ? delayed : immediate).push([a, e]);
      }
    }

    // Webhook deliveries and background jobs travel on separate queues.
    const isWebhook = (m: { body: QueueMessage }) => m.body.kind === "webhook";
    for (const batch of batchesBySize(messages.filter(isWebhook))) await this.env.EVENTS.sendBatch(batch);
    for (const batch of batchesBySize(messages.filter((m) => !isWebhook(m)))) await this.env.JOBS.sendBatch(batch);
    for (const [a, e] of delayed) {
      try {
        await this.env.AUTOMATIONS.create({
          id: `${wid}-${a.id}-${e.seq}`,
          params: { workspace_id: wid, automation_id: a.id as string, event_seq: e.seq as number, delay_minutes: a.delay_minutes as number },
        });
      } catch (err) {
        // Same id already created on an earlier attempt: fine.
        if (!/already exists/i.test(String(err))) throw err;
      }
    }
    for (const [a, e] of immediate) await this.runAutomation(a, e, false);
    const last = pending[pending.length - 1].seq as number;
    this.sql.exec(`UPDATE events SET dispatched = 1 WHERE dispatched = 0 AND seq <= ?`, last);

    if (this.sql.exec(`SELECT 1 FROM events WHERE dispatched = 0 LIMIT 1`).toArray().length) {
      await this.ctx.storage.setAlarm(Date.now() + 50);
    }
  }

  /** Called by the AutomationWorkflow after its delay. */
  async runDelayedAutomation(automationId: string, eventSeq: number): Promise<string> {
    const a = this.rows(`SELECT * FROM automations WHERE id = ?`, automationId)[0];
    const e = this.sql.exec(`SELECT * FROM events WHERE seq = ?`, eventSeq).toArray()[0];
    if (!a || !a.enabled) return "skipped: automation removed or disabled";
    if (!e) return "skipped: event not found";
    return this.runAutomation(a, e, true);
  }

  private async runAutomation(a: Values, e: Row, recheck: boolean): Promise<string> {
    let claimed = this.sql.exec(
      `INSERT OR IGNORE INTO automation_runs (automation_id, event_seq, status, at) VALUES (?, ?, 'running', ?)`,
      a.id as string,
      e.seq,
      Date.now(),
    ).rowsWritten;
    // A run that failed part-way is picked up again by its retry (and only by one retry at a time).
    if (claimed === 0) {
      claimed = this.sql.exec(`UPDATE automation_runs SET status = 'running', at = ? WHERE automation_id = ? AND event_seq = ? AND status = 'retry'`, Date.now(), a.id as string, e.seq).rowsWritten;
    }
    if (claimed === 0) return "skipped: already ran";
    const alreadyDone = Number(this.sql.exec(`SELECT done_actions FROM automation_runs WHERE automation_id = ? AND event_seq = ?`, a.id as string, e.seq).one().done_actions);
    const finish = (status: string, detail: string | null) => {
      this.sql.exec(`UPDATE automation_runs SET status = ?, detail = ? WHERE automation_id = ? AND event_seq = ?`, status, detail, a.id as string, e.seq);
      this.sql.exec(
        `UPDATE automations SET run_count = run_count + ?, last_run_at = ?, last_error = ? WHERE id = ?`,
        status === "done" ? 1 : 0,
        Date.now(),
        status === "failed" ? detail : null,
        a.id as string,
      );
      return `${status}${detail ? `: ${detail}` : ""}`;
    };

    const type = e.object_type as ObjectType;
    const record = this.sql.exec(`SELECT * FROM ${type} WHERE id = ? AND deleted_at IS NULL`, e.object_id).toArray()[0];
    if (!record) return finish("skipped", "record no longer exists");
    if (recheck && e.type === "stage_changed") {
      const data = JSON.parse(e.data as string);
      if (record.stage_id !== data.to) return finish("skipped", "deal moved on before the delay ended");
    }

    const actor = { id: `automation:${a.id}` };
    const title = recordTitle(type, record);
    const actions = a.actions as AutomationAction[];
    try {
      for (let i = alreadyDone; i < actions.length; i++) {
        const action = actions[i];
        // Recorded after each action, so a retry never repeats one that worked (a second task, a second email).
        const markDone = () => this.sql.exec(`UPDATE automation_runs SET done_actions = ? WHERE automation_id = ? AND event_seq = ?`, i + 1, a.id as string, e.seq);
        if (action.type === "create_task") {
          const assignee =
            action.assign_to === "owner" ? (record.owner_id as string | null) : action.assign_to === "actor" && !String(e.actor_id).includes(":") ? (e.actor_id as string) : null;
          this.ctx.storage.transactionSync(() =>
            this.insertRecord(
              "tasks",
              {
                title: fill(action.title, title),
                due_at: Date.now() + action.due_in_days * DAY,
                assignee_id: assignee,
                related_type: type === "tasks" ? null : type,
                related_id: type === "tasks" ? null : (record.id as string),
              },
              actor,
            ),
          );
          this.broadcast({ type: "change", object_type: "tasks", id: null, op: "create", actor_id: actor.id });
          markDone();
        } else if (action.type === "set_owner") {
          if (type !== "tasks") await this.update(type, record.id as string, { owner_id: action.user_id }, actor);
          markDone();
        } else if (action.type === "notify_owner") {
          const owner = record.owner_id
            ? await this.env.DB.prepare(
                `SELECT u.email FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.id = ? AND m.workspace_id = ?`,
              )
                .bind(record.owner_id as string, this.workspaceId())
                .first<{ email: string }>()
            : null;
          if (!owner) {
            markDone(); // No owner to notify: nothing to do.
            continue;
          }
          if (!(await this.reserveDaily("email"))) throw new AppError("rate_limited", "Daily workspace email limit reached");
          await sendMail(this.env, {
            from: { email: this.env.MAIL_FROM, name: "CRM automations" },
            to: owner.email,
            subject: fill(action.subject, title),
            text: `${fill(action.message, title)}\n\n${this.env.APP_URL}/w/${this.workspaceId()}/${type}/${record.id}`,
          });
          markDone();
        } else {
          markDone();
        }
      }
      return finish("done", null);
    } catch (err) {
      if (recheck && !(err instanceof AppError)) {
        // Hand the run to AutomationWorkflow's retry, which resumes after the actions that already worked.
        this.sql.exec(`UPDATE automation_runs SET status = 'retry' WHERE automation_id = ? AND event_seq = ?`, a.id as string, e.seq);
        this.sql.exec(`UPDATE automations SET last_run_at = ?, last_error = ? WHERE id = ?`, Date.now(), String(err).slice(0, 300), a.id as string);
        throw err;
      }
      return finish("failed", err instanceof AppError ? err.detail : String(err).slice(0, 300));
    }
  }

  private webhookEvent(wid: string, e: Row, name: string): WebhookEvent {
    const type = e.object_type as string;
    let record: Values | null = null;
    if (!String(e.type).match(/deleted/) && e.object_id) {
      if (["people", "companies", "deals", "tasks", "records"].includes(type)) {
        const r = this.sql.exec(`${SELECT[type as ObjectType]} WHERE t.id = ?`, e.object_id).toArray()[0];
        record = r ? parseRow(r) : null;
      } else if (type === "quotes") {
        const r = this.sql.exec(`SELECT * FROM quotes WHERE id = ?`, e.object_id).toArray()[0];
        if (r) record = { ...parseRow(r), lines: this.rows(`SELECT * FROM quote_lines WHERE quote_id = ? ORDER BY position`, e.object_id) };
      } else if (type === "activities") {
        const r = this.sql.exec(`SELECT * FROM activities WHERE id = ?`, e.object_id).toArray()[0];
        if (r) {
          record = parseRow(r);
          record.links = this.rows(`SELECT object_type, object_id FROM activity_links WHERE activity_id = ?`, e.object_id);
        }
      }
    }
    return {
      id: `evt_${wid}_${e.seq}`,
      type: name,
      occurred_at: new Date(e.at as number).toISOString(),
      workspace_id: wid,
      object_id: e.object_id as string | null,
      actor_id: e.actor_id as string | null,
      changes: JSON.parse(e.data as string),
      record,
    };
  }

  async listWebhooks(): Promise<Values[]> {
    return this.rows(
      `SELECT id, url, events, enabled, created_at, last_status, last_error, last_attempt_at, consecutive_failures FROM webhooks ORDER BY created_at`,
    );
  }

  /** Returns the signing secret once; it is never readable again through the API. */
  async createWebhook(input: { url: string; events: string[] }, actor: Actor): Promise<Values> {
    if ((this.sql.exec(`SELECT count(*) AS n FROM webhooks`).one().n as number) >= 20) throw new AppError("forbidden", "Webhook limit reached (20)");
    const id = ulid();
    const secret = `whsec_${randomToken(24)}`;
    this.sql.exec(
      `INSERT INTO webhooks (id, url, events, secret, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      id,
      input.url,
      JSON.stringify(input.events),
      secret,
      actor.id,
      Date.now(),
    );
    this.event("created", "webhooks", id, actor.id, { url: input.url });
    return { id, url: input.url, events: input.events, secret };
  }

  async deleteWebhook(id: string, actor: Actor): Promise<void> {
    if (this.sql.exec(`DELETE FROM webhooks WHERE id = ?`, id).rowsWritten === 0) throw new AppError("not_found", "Webhook not found");
    this.event("deleted", "webhooks", id, actor.id);
  }

  async setWebhookEnabled(id: string, enabled: boolean): Promise<void> {
    const r = this.sql.exec(`UPDATE webhooks SET enabled = ?, consecutive_failures = 0 WHERE id = ?`, enabled ? 1 : 0, id);
    if (r.rowsWritten === 0) throw new AppError("not_found", "Webhook not found");
  }

  /** Look up current webhook URL, secret, and enabled status at delivery time. */
  async webhookForDelivery(id: string): Promise<{ url: string; secret: string; enabled: boolean } | null> {
    const h = this.sql.exec(`SELECT url, secret, enabled FROM webhooks WHERE id = ?`, id).toArray()[0];
    return h ? { url: h.url as string, secret: h.secret as string, enabled: Boolean(h.enabled) } : null;
  }

  /** A one-off test delivery, bypassing the outbox. */
  async pingWebhook(id: string): Promise<void> {
    const h = this.sql.exec(`SELECT id FROM webhooks WHERE id = ?`, id).toArray()[0];
    if (!h) throw new AppError("not_found", "Webhook not found");
    const wid = this.workspaceId()!;
    await this.env.EVENTS.send({
      kind: "webhook",
      workspace_id: wid,
      webhook_id: id,
      event: {
        id: `evt_${wid}_ping_${ulid()}`,
        type: "ping",
        occurred_at: new Date().toISOString(),
        workspace_id: wid,
        object_id: null,
        actor_id: null,
        changes: {},
        record: null,
      },
    });
  }

  /** Delivery outcome from the queue consumer. Auto-disables after 25 straight failures. */
  async recordWebhookResult(id: string, result: { ok: boolean; status: number | null; error: string | null }): Promise<void> {
    if (result.ok) {
      this.sql.exec(
        `UPDATE webhooks SET last_status = ?, last_error = NULL, last_attempt_at = ?, consecutive_failures = 0 WHERE id = ?`,
        result.status,
        Date.now(),
        id,
      );
    } else {
      this.sql.exec(
        `UPDATE webhooks SET last_status = ?, last_error = ?, last_attempt_at = ?, consecutive_failures = consecutive_failures + 1,
         enabled = CASE WHEN consecutive_failures + 1 >= 25 THEN 0 ELSE enabled END WHERE id = ?`,
        result.status,
        result.error,
        Date.now(),
        id,
      );
    }
  }

  async listAutomations(): Promise<Values[]> {
    return this.rows(`SELECT * FROM automations ORDER BY created_at`);
  }

  async saveAutomation(input: AutomationInput, actor: Actor, id?: string): Promise<Values> {
    if (input.trigger.type === "stage_changed" && !this.sql.exec(`SELECT 1 FROM stages WHERE id = ?`, input.trigger.stage_id).toArray().length) {
      throw new AppError("validation", "Stage not found");
    }
    for (const a of input.actions) {
      if (a.type === "set_owner") {
        const m = await this.env.DB.prepare(`SELECT 1 FROM memberships WHERE workspace_id = ? AND user_id = ?`).bind(this.workspaceId(), a.user_id).first();
        if (!m) throw new AppError("validation", "Owner must be a workspace member");
      }
    }
    const now = Date.now();
    if (id) {
      const r = this.sql.exec(
        `UPDATE automations SET name = ?, trigger = ?, delay_minutes = ?, actions = ?, enabled = ?, updated_at = ? WHERE id = ?`,
        input.name,
        JSON.stringify(input.trigger),
        input.delay_minutes,
        JSON.stringify(input.actions),
        input.enabled ? 1 : 0,
        now,
        id,
      );
      if (r.rowsWritten === 0) throw new AppError("not_found", "Automation not found");
    } else {
      if ((this.sql.exec(`SELECT count(*) AS n FROM automations`).one().n as number) >= 50) throw new AppError("forbidden", "Automation limit reached (50)");
      id = ulid();
      this.sql.exec(
        `INSERT INTO automations (id, name, trigger, delay_minutes, actions, enabled, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.name,
        JSON.stringify(input.trigger),
        input.delay_minutes,
        JSON.stringify(input.actions),
        input.enabled ? 1 : 0,
        actor.id,
        now,
        now,
      );
    }
    return this.rows(`SELECT * FROM automations WHERE id = ?`, id)[0];
  }

  async deleteAutomation(id: string): Promise<void> {
    if (this.sql.exec(`DELETE FROM automations WHERE id = ?`, id).rowsWritten === 0) throw new AppError("not_found", "Automation not found");
  }

  // ---------------------------------------------------------------- duplicates

  /** Likely duplicates: same name at the same company (people) or same name (companies). */
  async findDuplicates(type: "people" | "companies", limit = 50, viewer?: ViewerScope): Promise<Values[][]> {
    const key =
      type === "people"
        ? `lower(trim(first_name || ' ' || coalesce(last_name, ''))) || '|' || coalesce(company_id, '')`
        : `lower(trim(name))`;
    const mine = this.isOwnerOnly(viewer) ? viewer!.userId : null;
    const groups = this.sql
      .exec(
        `SELECT ${key} AS k, group_concat(id) AS ids FROM ${type} WHERE deleted_at IS NULL ${mine ? "AND owner_id = ?" : ""}
         GROUP BY k HAVING count(*) > 1 ORDER BY max(updated_at) DESC LIMIT ?`,
        ...(mine ? [mine] : []),
        limit,
      )
      .toArray();
    return groups.map((g) => {
      const ids = String(g.ids).split(",");
      const rows: Values[] = [];
      for (let i = 0; i < ids.length; i += 50) {
        const chunk = ids.slice(i, i + 50);
        rows.push(...this.rows(`${SELECT[type]} WHERE t.id IN (${chunk.map(() => "?").join(",")})`, ...chunk));
      }
      return rows.sort((a, b) => Number(a.created_at) - Number(b.created_at));
    });
  }

  /**
   * Merge `loserId` into `winnerId`: relationships, timeline and tasks move over,
   * empty fields are filled from the duplicate, and the duplicate is soft-deleted.
   */
  async merge(type: "people" | "companies", winnerId: string, loserId: string, actor: Actor, viewer?: ViewerScope): Promise<Values> {
    if (winnerId === loserId) throw new AppError("validation", "Can't merge a record with itself");
    this.ctx.storage.transactionSync(() => {
      const winner = assertRecordVisibleTo(this.sql, type, winnerId, viewer);
      const loser = assertRecordVisibleTo(this.sql, type, loserId, viewer);
      const now = Date.now();
      // Free unique keys on the duplicate first so they can move to the winner.
      const uniqueCol = type === "people" ? "email" : "domain";
      this.sql.exec(`UPDATE ${type} SET deleted_at = ?, updated_at = ?, version = version + 1, ${uniqueCol} = NULL WHERE id = ?`, now, now, loserId);

      const fill: Values = {};
      for (const col of WRITABLE[type]) if ((winner[col] === null || winner[col] === "") && loser[col] !== null) fill[col] = loser[col];
      const custom = { ...JSON.parse(loser.custom as string), ...JSON.parse(winner.custom as string) };
      const sets = [...Object.keys(fill).map((k) => `${k} = ?`), "custom = ?", "updated_at = ?", "version = version + 1"];
      this.sql.exec(`UPDATE ${type} SET ${sets.join(", ")} WHERE id = ?`, ...(Object.values(fill) as SqlStorageValue[]), JSON.stringify(custom), now, winnerId);

      if (type === "people") {
        this.sql.exec(`UPDATE deals SET person_id = ? WHERE person_id = ?`, winnerId, loserId);
        this.sql.exec(`UPDATE records SET person_id = ? WHERE person_id = ?`, winnerId, loserId);
      } else {
        this.sql.exec(`UPDATE records SET company_id = ? WHERE company_id = ?`, winnerId, loserId);
        this.sql.exec(`UPDATE people SET company_id = ? WHERE company_id = ?`, winnerId, loserId);
        this.sql.exec(`UPDATE deals SET company_id = ? WHERE company_id = ?`, winnerId, loserId);
      }
      this.sql.exec(`UPDATE tasks SET related_id = ? WHERE related_type = ? AND related_id = ?`, winnerId, type, loserId);
      // Everything else that hangs off the duplicate moves too; otherwise it vanishes now (deal
      // contacts, tags) or with the trash purge 30 days later (attachments and their files).
      // OR IGNORE skips rows the winner already has; the DELETEs drop those leftovers.
      if (type === "people") {
        this.sql.exec(`UPDATE OR IGNORE deal_people SET person_id = ? WHERE person_id = ?`, winnerId, loserId);
        this.sql.exec(`DELETE FROM deal_people WHERE person_id = ?`, loserId);
        this.sql.exec(`UPDATE sequence_enrollments SET person_id = ? WHERE person_id = ?`, winnerId, loserId);
        this.sql.exec(`UPDATE email_tracking SET person_id = ? WHERE person_id = ?`, winnerId, loserId);
        this.sql.exec(`UPDATE bookings SET person_id = ? WHERE person_id = ?`, winnerId, loserId);
        this.sql.exec(`UPDATE reply_tokens SET person_id = ? WHERE person_id = ?`, winnerId, loserId);
      }
      this.sql.exec(`UPDATE OR IGNORE record_tags SET object_id = ? WHERE object_type = ? AND object_id = ?`, winnerId, type, loserId);
      this.sql.exec(`DELETE FROM record_tags WHERE object_type = ? AND object_id = ?`, type, loserId);
      this.sql.exec(`UPDATE attachments SET object_id = ? WHERE object_type = ? AND object_id = ?`, winnerId, type, loserId);
      this.sql.exec(`UPDATE suggestions SET object_id = ? WHERE object_type = ? AND object_id = ? AND status = 'open'`, winnerId, type, loserId);
      this.sql.exec(
        `INSERT OR IGNORE INTO activity_links (activity_id, object_type, object_id, occurred_at)
         SELECT activity_id, object_type, ?, occurred_at FROM activity_links WHERE object_type = ? AND object_id = ?`,
        winnerId,
        type,
        loserId,
      );
      this.sql.exec(`DELETE FROM activity_links WHERE object_type = ? AND object_id = ?`, type, loserId);
      this.sql.exec(
        `UPDATE ${type} SET last_activity_at = max(coalesce(last_activity_at, 0), ?) WHERE id = ?`,
        (loser.last_activity_at as number) ?? 0,
        winnerId,
      );
      this.insertActivity(
        { type: "system", subject: `Merged duplicate "${recordTitle(type, loser)}" into this record`, actor_id: actor.id, metadata: { merged_id: loserId } },
        [[type, winnerId]],
      );
      this.event("merged", type, winnerId, actor.id, { merged_id: loserId });
      this.event("deleted", type, loserId, actor.id, { merged_into: winnerId });
      this.unindex(type, loserId);
      this.index(type, winnerId);
    });
    this.broadcast({ type: "change", object_type: type, id: winnerId, op: "update", actor_id: actor.id });
    this.broadcast({ type: "change", object_type: type, id: loserId, op: "delete", actor_id: actor.id });
    return this.get(type, winnerId, viewer);
  }

  // ---------------------------------------------------------------- outbound email

  /** Log an email sent from the CRM to a person (and their company and open deals). */
  // ---------------------------------------------------------------- reply capture

  async emailSettings(): Promise<{ capture_replies: boolean; track_opens: boolean; track_clicks: boolean }> {
    const rows = this.sql.exec(`SELECT key, value FROM meta WHERE key IN ('capture_replies', 'track_email_opens', 'track_email_clicks')`).toArray();
    const map = new Map(rows.map((r) => [r.key as string, r.value as string]));
    return {
      capture_replies: map.get("capture_replies") === "1",
      track_opens: map.get("track_email_opens") === "1",
      track_clicks: map.get("track_email_clicks") === "1",
    };
  }

  async saveEmailSettings(input: z.infer<typeof emailSettingsInput>): Promise<{ capture_replies: boolean; track_opens: boolean; track_clicks: boolean }> {
    this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('capture_replies', ?)`, input.capture_replies ? "1" : "0");
    if (input.track_opens !== undefined) {
      this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('track_email_opens', ?)`, input.track_opens ? "1" : "0");
    }
    if (input.track_clicks !== undefined) {
      this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('track_email_clicks', ?)`, input.track_clicks ? "1" : "0");
    }
    return this.emailSettings();
  }

  /**
   * A token for the Reply-To address of an email sent from the CRM, when reply
   * capture is on. Tokens are random and single-purpose: they only identify
   * which person and rep a reply belongs to.
   */
  async createReplyToken(personId: string, userId: string): Promise<string | null> {
    if (!(await this.emailSettings()).capture_replies) return null;
    // 80 random bits as hex: safe in an email address and case-insensitive.
    const token = [...crypto.getRandomValues(new Uint8Array(10))].map((b) => b.toString(16).padStart(2, "0")).join("");
    this.sql.exec(`INSERT INTO reply_tokens (token, person_id, user_id, created_at) VALUES (?, ?, ?, ?)`, token, personId, userId, Date.now());
    // Replies after a year are rare; forget old tokens.
    this.sql.exec(`DELETE FROM reply_tokens WHERE created_at < ?`, Date.now() - 365 * DAY);
    return token;
  }

  async replyTarget(token: string): Promise<{ person_id: string; user_id: string } | null> {
    const r = this.sql.exec(`SELECT person_id, user_id FROM reply_tokens WHERE token = ?`, token).toArray()[0];
    return r ? { person_id: r.person_id as string, user_id: r.user_id as string } : null;
  }

  /** Whether an email with this Message-ID has already been logged. */
  async hasEmailMessage(messageId: string): Promise<boolean> {
    return this.sql.exec(`SELECT 1 FROM activities WHERE source = 'email' AND external_id = ? LIMIT 1`, messageId).toArray().length > 0;
  }

  /** Log a customer's reply on the person, their company and open deals. Deduped by Message-ID. */
  async logReply(input: { person_id: string; user_id: string; message_id: string; subject: string; text: string; from: EmailAddress; occurred_at: number; raw_key: string | null }): Promise<string | null> {
    const existing = this.sql.exec(`SELECT id FROM activities WHERE source = 'email' AND external_id = ?`, input.message_id).toArray()[0];
    if (existing) return null;
    const id = this.ctx.storage.transactionSync(() => {
      const person = this.sql.exec(`SELECT id, company_id FROM people WHERE id = ? AND deleted_at IS NULL`, input.person_id).toArray()[0];
      if (!person) return null;
      const links: [string, string][] = [["people", input.person_id]];
      if (person.company_id) links.push(["companies", person.company_id as string]);
      for (const d of this.sql
        .exec(`SELECT d.id FROM deals d JOIN stages s ON s.id = d.stage_id WHERE d.person_id = ? AND d.deleted_at IS NULL AND s.kind = 'open'`, input.person_id)
        .toArray()) {
        links.push(["deals", d.id as string]);
      }
      this.sql.exec(
        `UPDATE sequence_enrollments SET status = 'replied', next_run_at = NULL, updated_at = ? WHERE person_id = ? AND status = 'active'`,
        Date.now(),
        input.person_id,
      );
      return this.insertActivity(
        {
          type: "email",
          subject: input.subject,
          body: input.text.slice(0, 100_000),
          direction: "inbound",
          occurred_at: input.occurred_at,
          actor_id: input.user_id,
          source: "email",
          external_id: input.message_id,
          metadata: { from: input.from, raw_key: input.raw_key, captured_reply: true },
        },
        links,
      );
    });
    if (id) this.broadcast({ type: "change", object_type: "activities", id, op: "create", actor_id: null });
    return id;
  }

  async logOutboundEmail(
    input: {
      person_id: string;
      deal_id?: string | null;
      subject: string;
      body: string;
      message_id: string | null;
      from: { email: string; name: string | null };
      to: string;
      reply_to?: string;
      attachments?: string[];
    },
    actor: Actor,
    /** Open/click tracking for the email, recorded in the same call (sequence sends). */
    tracking?: { open_token: string; sender_id: string; links: { token: string; target_url: string }[] },
  ): Promise<Values> {
    const id = this.ctx.storage.transactionSync(() => {
      const person = this.sql.exec(`SELECT id, company_id FROM people WHERE id = ? AND deleted_at IS NULL`, input.person_id).toArray()[0];
      if (!person) throw new AppError("not_found", "Person not found");
      const seen = new Set<string>();
      const links: [string, string][] = [];
      const addLink = (t: string, oid: string) => {
        const key = `${t}:${oid}`;
        if (!seen.has(key)) {
          seen.add(key);
          links.push([t, oid]);
        }
      };
      addLink("people", input.person_id);
      if (person.company_id) addLink("companies", person.company_id as string);
      if (input.deal_id) {
        const deal = this.sql.exec(`SELECT id, company_id FROM deals WHERE id = ? AND deleted_at IS NULL`, input.deal_id).toArray()[0];
        if (deal) {
          addLink("deals", deal.id as string);
          if (deal.company_id) addLink("companies", deal.company_id as string);
        }
      }
      for (const d of this.sql
        .exec(
          `SELECT d.id FROM deals d JOIN stages s ON s.id = d.stage_id
           WHERE d.id IN (SELECT id FROM deals WHERE person_id = ? UNION SELECT deal_id FROM deal_people WHERE person_id = ?)
             AND d.deleted_at IS NULL AND s.kind = 'open'`,
          input.person_id,
          input.person_id,
        )
        .toArray()) {
        addLink("deals", d.id as string);
      }
      return this.insertActivity(
        {
          type: "email",
          subject: input.subject,
          body: input.body,
          direction: "outbound",
          actor_id: actor.id,
          source: input.message_id ? "email" : "app",
          external_id: input.message_id,
          metadata: {
            from: input.from,
            to: [{ email: input.to }],
            sent_from_crm: true,
            ...(input.reply_to ? { reply_to: input.reply_to } : {}),
            ...(input.attachments?.length ? { attachments: input.attachments } : {}),
          },
        },
        links,
      );
    });
    this.broadcast({ type: "change", object_type: "activities", id, op: "create", actor_id: actor.id });
    if (tracking) {
      await this.createEmailTracking({ ...tracking, activity_id: id, person_id: input.person_id, subject: input.subject });
    }
    return parseRow(this.sql.exec(`SELECT * FROM activities WHERE id = ?`, id).one());
  }

  // ---------------------------------------------------------------- price book and quotes

  async listProducts(includeInactive = false): Promise<Values[]> {
    return this.rows(`SELECT * FROM products ${includeInactive ? "" : "WHERE active = 1"} ORDER BY lower(name)`);
  }

  async saveProduct(input: ProductInput, id?: string): Promise<Values> {
    const now = Date.now();
    const pid = id ?? ulid();
    if (id) {
      const res = this.sql.exec(
        `UPDATE products SET name = ?, sku = ?, description = ?, unit_price_minor = ?, currency = ?, active = ?, updated_at = ? WHERE id = ?`,
        input.name, input.sku ?? null, input.description ?? null, input.unit_price_minor, input.currency, +input.active, now, id,
      );
      if (res.rowsWritten === 0) throw new AppError("not_found", "Product not found");
    } else {
      if ((this.sql.exec(`SELECT count(*) AS n FROM products`).one().n as number) >= 5000) throw new AppError("validation", "Up to 5,000 products");
      this.sql.exec(
        `INSERT INTO products (id, name, sku, description, unit_price_minor, currency, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        pid, input.name, input.sku ?? null, input.description ?? null, input.unit_price_minor, input.currency, +input.active, now, now,
      );
    }
    this.broadcast({ type: "change", object_type: "products", id: pid, op: id ? "update" : "create", actor_id: null });
    return this.rows(`SELECT * FROM products WHERE id = ?`, pid)[0];
  }

  /** Quotes keep their own copy of each line, so deleting a product never changes a quote. */
  async deleteProduct(id: string): Promise<void> {
    if (this.sql.exec(`DELETE FROM products WHERE id = ?`, id).rowsWritten === 0) throw new AppError("not_found", "Product not found");
    this.broadcast({ type: "change", object_type: "products", id, op: "delete", actor_id: null });
  }

  async quoteSettings(): Promise<QuoteSettings> {
    const raw = this.sql.exec(`SELECT value FROM meta WHERE key = 'quote_settings'`).toArray()[0]?.value as string | undefined;
    return quoteSettingsInput.parse(raw ? JSON.parse(raw) : {});
  }

  async saveQuoteSettings(input: QuoteSettings): Promise<QuoteSettings> {
    this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('quote_settings', ?)`, JSON.stringify(input));
    return input;
  }

  async listQuotes(dealId?: string, viewer?: ViewerScope): Promise<Values[]> {
    const mine = this.isOwnerOnly(viewer) ? viewer!.userId : null;
    return this.rows(
      `SELECT q.id, q.number, q.title, q.status, q.currency, q.total_minor, q.valid_until, q.sent_at, q.updated_at, q.deal_id, d.name AS deal_name
       FROM quotes q JOIN deals d ON d.id = q.deal_id WHERE q.deleted_at IS NULL AND d.deleted_at IS NULL ${dealId ? "AND q.deal_id = ?" : ""} ${mine ? "AND d.owner_id = ?" : ""}
       ORDER BY q.number DESC LIMIT 500`,
      ...(dealId ? [dealId] : []),
      ...(mine ? [mine] : []),
    );
  }

  /** A quote belongs to its deal: in owner-only mode, only the deal's owner (or an admin) may see or act on it. */
  async assertQuoteVisible(id: string, viewer: ViewerScope): Promise<void> {
    if (!this.isOwnerOnly(viewer)) return;
    const row = this.sql.exec(`SELECT d.owner_id FROM quotes q JOIN deals d ON d.id = q.deal_id WHERE q.id = ?`, id).toArray()[0];
    if (!row) throw new AppError("not_found", "Quote not found");
    if (row.owner_id !== viewer.userId) throw new AppError("forbidden", "You only have access to records assigned to you.");
  }

  /** Throws unless the viewer may see this record (owner-only mode). For routes that act on a record without reading it. */
  async assertVisible(type: ObjectType, id: string, viewer: ViewerScope): Promise<void> {
    assertRecordVisibleTo(this.sql, type, id, viewer);
  }

  async getQuote(id: string, viewer?: ViewerScope): Promise<Values> {
    if (viewer) await this.assertQuoteVisible(id, viewer);
    const q = this.rows(
      `SELECT q.*, d.name AS deal_name, d.person_id AS deal_person_id FROM quotes q JOIN deals d ON d.id = q.deal_id WHERE q.id = ? AND q.deleted_at IS NULL`,
      id,
    )[0];
    if (!q) throw new AppError("not_found", "Quote not found");
    return { ...q, lines: this.rows(`SELECT * FROM quote_lines WHERE quote_id = ? ORDER BY position`, id) };
  }

  async createQuote(input: QuoteInput, actor: Actor): Promise<Values> {
    const settings = await this.quoteSettings();
    const id = ulid();
    this.ctx.storage.transactionSync(() => {
      const deal = this.sql.exec(`SELECT * FROM deals WHERE id = ? AND deleted_at IS NULL`, input.deal_id).toArray()[0];
      if (!deal) throw new AppError("validation", "Deal not found");
      const n = Number(this.sql.exec(`SELECT value FROM meta WHERE key = 'quote_seq'`).toArray()[0]?.value ?? 0);
      const used = Number(this.sql.exec(`SELECT coalesce(max(number), 0) AS m FROM quotes`).one().m);
      const number = Math.max(n, used, 1000) + 1;
      this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('quote_seq', ?)`, String(number));
      const now = Date.now();
      const validUntil = input.valid_until ?? new Date(now + settings.valid_days * DAY).toISOString().slice(0, 10);
      this.sql.exec(
        `INSERT INTO quotes (id, number, deal_id, title, currency, valid_until, discount_bp, tax_bp, tax_label, notes, terms, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, number, input.deal_id, input.title ?? (deal.name as string), deal.currency as string, validUntil,
        input.discount_bp, input.tax_bp ?? settings.default_tax_bp, input.tax_label ?? settings.tax_label, input.notes ?? null,
        input.terms ?? (settings.default_terms || null), actor.id, now, now,
      );
      this.writeQuoteLines(id, deal.currency as string, input.lines);
      this.refreshQuote(id);
      this.quoteActivity(id, `Quote Q-${number} created`, actor.id);
      this.event("created", "quotes", id, actor.id, { number, deal_id: input.deal_id });
    });
    this.broadcast({ type: "change", object_type: "quotes", id, op: "create", actor_id: actor.id });
    return this.getQuote(id);
  }

  async updateQuote(id: string, patch: z.infer<typeof quotePatch>, actor: Actor, expectedVersion?: number): Promise<Values> {
    this.ctx.storage.transactionSync(() => {
      const q = this.sql.exec(`SELECT * FROM quotes WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0];
      if (!q) throw new AppError("not_found", "Quote not found");
      if (q.status !== "draft") throw new AppError("conflict", "This quote has been sent, so it can't be changed. Duplicate it to make a new version.");
      if (expectedVersion !== undefined && q.version !== expectedVersion) {
        throw new AppError("conflict", "This quote was changed by someone else. Reload to see the latest version.");
      }
      const cols = ["title", "valid_until", "discount_bp", "tax_bp", "tax_label", "notes", "terms"] as const;
      const sets: string[] = [];
      const args: SqlStorageValue[] = [];
      for (const c of cols) if (patch[c] !== undefined) sets.push(`${c} = ?`), args.push(patch[c] as SqlStorageValue);
      if (sets.length) this.sql.exec(`UPDATE quotes SET ${sets.join(", ")} WHERE id = ?`, ...args, id);
      if (patch.lines) this.writeQuoteLines(id, q.currency as string, patch.lines);
      this.sql.exec(`UPDATE quotes SET updated_at = ?, version = version + 1 WHERE id = ?`, Date.now(), id);
      this.refreshQuote(id);
      this.event("updated", "quotes", id, actor.id, {});
    });
    this.broadcast({ type: "change", object_type: "quotes", id, op: "update", actor_id: actor.id });
    return this.getQuote(id);
  }

  /** Statuses move draft → sent → accepted/declined (a verbal yes can go straight from draft). */
  async setQuoteStatus(id: string, status: QuoteStatus, actor: Actor, sentTo?: string): Promise<Values> {
    this.ctx.storage.transactionSync(() => {
      const q = this.sql.exec(`SELECT * FROM quotes WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0];
      if (!q) throw new AppError("not_found", "Quote not found");
      const allowed: Record<string, QuoteStatus[]> = { draft: ["sent", "accepted", "declined"], sent: ["accepted", "declined"], accepted: ["sent"], declined: ["sent"] };
      if (!allowed[q.status as string].includes(status)) throw new AppError("conflict", `A ${q.status} quote can't be marked ${status}`);
      const now = Date.now();
      const label = `Q-${q.number}`;
      if (status === "sent") {
        this.refreshQuote(id); // freeze the latest bill-to details
        this.sql.exec(`UPDATE quotes SET status = 'sent', sent_at = coalesce(sent_at, ?), sent_to = coalesce(?, sent_to), decided_at = NULL, updated_at = ?, version = version + 1 WHERE id = ?`, now, sentTo ?? null, now, id);
        this.quoteActivity(id, sentTo ? `Quote ${label} sent to ${sentTo}` : `Quote ${label} marked as sent`, actor.id);
      } else {
        this.sql.exec(`UPDATE quotes SET status = ?, decided_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`, status, now, now, id);
        const amount = new Intl.NumberFormat("en-US", { style: "currency", currency: q.currency as string }).format((q.total_minor as number) / 100);
        if (status === "accepted") {
          // The accepted quote is the deal's value now.
          const deal = this.sql.exec(`SELECT * FROM deals WHERE id = ? AND deleted_at IS NULL`, q.deal_id).toArray()[0];
          if (deal) {
            this.sql.exec(`UPDATE deals SET amount_minor = ?, currency = ?, updated_at = ?, version = version + 1 WHERE id = ?`, q.total_minor, q.currency, now, q.deal_id);
            this.event("updated", "deals", q.deal_id as string, actor.id, { amount_minor: { from: deal.amount_minor, to: q.total_minor } });
          }
        }
        this.quoteActivity(id, `Quote ${label} ${status} (${amount})`, actor.id);
      }
      this.event(status, "quotes", id, actor.id, { number: q.number, total_minor: q.total_minor, currency: q.currency });
    });
    this.broadcast({ type: "change", object_type: "quotes", id, op: "update", actor_id: actor.id });
    return this.getQuote(id);
  }

  async duplicateQuote(id: string, actor: Actor): Promise<Values> {
    const q = await this.getQuote(id);
    return this.createQuote(
      {
        deal_id: q.deal_id as string,
        title: q.title as string | null,
        valid_until: null,
        discount_bp: q.discount_bp as number,
        tax_bp: q.tax_bp as number,
        tax_label: q.tax_label as string | null,
        notes: q.notes as string | null,
        terms: q.terms as string | null,
        lines: (q.lines as Values[]).map((l) => ({
          product_id: null,
          name: l.name as string,
          description: l.description as string | null,
          quantity_milli: l.quantity_milli as number,
          unit_price_minor: l.unit_price_minor as number,
          discount_bp: l.discount_bp as number,
        })),
      },
      actor,
    );
  }

  async deleteQuote(id: string, actor: Actor): Promise<string | null> {
    let key: string | null = null;
    this.ctx.storage.transactionSync(() => {
      const q = this.sql.exec(`SELECT * FROM quotes WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0];
      if (!q) throw new AppError("not_found", "Quote not found");
      if (q.status !== "draft") throw new AppError("conflict", "Only draft quotes can be deleted. Sent quotes stay as a record of what the customer saw.");
      key = (q.pdf_key as string) ?? null;
      this.sql.exec(`UPDATE quotes SET deleted_at = ?, pdf_key = NULL WHERE id = ?`, Date.now(), id);
      this.event("deleted", "quotes", id, actor.id, { number: q.number });
    });
    this.broadcast({ type: "change", object_type: "quotes", id, op: "delete", actor_id: actor.id });
    return key;
  }

  /** Remember the rendered PDF for this version of the quote; returns the key it replaced. */
  async setQuotePdf(id: string, version: number, key: string): Promise<string | null> {
    const q = this.sql.exec(`SELECT pdf_key, version FROM quotes WHERE id = ?`, id).toArray()[0];
    if (!q || q.version !== version) return null;
    this.sql.exec(`UPDATE quotes SET pdf_key = ?, pdf_version = ? WHERE id = ?`, key, version, id);
    return q.pdf_key && q.pdf_key !== key ? (q.pdf_key as string) : null;
  }

  private writeQuoteLines(quoteId: string, currency: string, lines: QuoteInput["lines"]) {
    this.sql.exec(`DELETE FROM quote_lines WHERE quote_id = ?`, quoteId);
    lines.forEach((l, i) => {
      if (l.product_id) {
        const p = this.sql.exec(`SELECT currency, name FROM products WHERE id = ?`, l.product_id).toArray()[0];
        if (!p) throw new AppError("validation", `Line ${i + 1}: product not found`);
        if (p.currency !== currency) throw new AppError("validation", `Line ${i + 1}: ${p.name} is priced in ${p.currency}, but this quote is in ${currency}`);
      }
      this.sql.exec(
        `INSERT INTO quote_lines (id, quote_id, position, product_id, name, description, quantity_milli, unit_price_minor, discount_bp, total_minor)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        ulid(), quoteId, i, l.product_id ?? null, l.name, l.description ?? null, l.quantity_milli, l.unit_price_minor, l.discount_bp ?? 0,
      );
    });
  }

  /** Recompute stored totals and (while a draft) the bill-to details from the deal. */
  private refreshQuote(id: string) {
    const q = this.sql.exec(`SELECT * FROM quotes WHERE id = ?`, id).one();
    const lines = this.sql.exec(`SELECT id, quantity_milli, unit_price_minor, discount_bp FROM quote_lines WHERE quote_id = ? ORDER BY position`, id).toArray();
    const t = computeTotals(lines as never, q.discount_bp as number, q.tax_bp as number);
    lines.forEach((l, i) => this.sql.exec(`UPDATE quote_lines SET total_minor = ? WHERE id = ?`, t.lines[i], l.id));
    let bill = q.bill_to as string;
    if (q.status === "draft") {
      const d = this.sql
        .exec(
          `SELECT d.person_id, c.name AS company_name, c.domain AS company_domain, p.first_name || coalesce(' ' || p.last_name, '') AS person_name, p.email AS person_email, p.title AS person_title
           FROM deals d LEFT JOIN companies c ON c.id = d.company_id LEFT JOIN people p ON p.id = d.person_id AND p.deleted_at IS NULL WHERE d.id = ?`,
          q.deal_id,
        )
        .one();
      bill = JSON.stringify({
        company_name: d.company_name ?? null,
        company_domain: d.company_domain ?? null,
        person_id: d.person_name ? d.person_id : null,
        person_name: d.person_name ?? null,
        person_email: d.person_email ?? null,
        person_title: d.person_title ?? null,
      });
    }
    this.sql.exec(
      `UPDATE quotes SET subtotal_minor = ?, discount_minor = ?, tax_minor = ?, total_minor = ?, bill_to = ? WHERE id = ?`,
      t.subtotal, t.discount, t.tax, t.total, bill, id,
    );
  }

  private quoteActivity(quoteId: string, subject: string, actorId: string | null) {
    const q = this.sql.exec(`SELECT deal_id FROM quotes WHERE id = ?`, quoteId).one();
    this.insertActivity({ type: "system", subject, actor_id: actorId, metadata: { quote_id: quoteId } }, [["deals", q.deal_id as string]]);
  }

  // ---------------------------------------------------------------- company directory

  /** Which directory listings are already companies here: linked before, or same website domain. */
  async directoryMatches(places: { id: string; domain: string | null }[], viewer?: ViewerScope): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    if (!places.length) return out;
    const ownerOnly = this.isOwnerOnly(viewer);
    const byExternal = new Map<string, string>();
    for (let i = 0; i < places.length; i += 50) {
      const ids = places.slice(i, i + 50).map((p) => p.id);
      const ownerClause = ownerOnly ? " AND c.owner_id = ?" : "";
      const args: SqlStorageValue[] = ownerOnly ? [...ids, viewer!.userId] : ids;
      for (const r of this.sql
        .exec(
          `SELECT m.external_id, c.id FROM import_map m JOIN companies c ON c.id = m.object_id AND c.deleted_at IS NULL
           WHERE m.source = 'directory' AND m.object_type = 'companies' AND m.external_id IN (${ids.map(() => "?").join(",")})${ownerClause}`,
          ...args,
        )
        .toArray()) {
        byExternal.set(r.external_id as string, r.id as string);
      }
    }
    const needDomain = [...new Set(places.filter((p) => !byExternal.has(p.id) && p.domain).map((p) => p.domain as string))];
    const byDomain = new Map<string, string>();
    for (let i = 0; i < needDomain.length; i += 50) {
      const domains = needDomain.slice(i, i + 50);
      const ownerClause = ownerOnly ? " AND owner_id = ?" : "";
      const args: SqlStorageValue[] = ownerOnly ? [...domains, viewer!.userId] : domains;
      for (const r of this.sql
        .exec(`SELECT domain, id FROM companies WHERE deleted_at IS NULL AND domain IN (${domains.map(() => "?").join(",")})${ownerClause}`, ...args)
        .toArray()) {
        byDomain.set(r.domain as string, r.id as string);
      }
    }
    for (const p of places) {
      const hit = byExternal.get(p.id) ?? (p.domain ? byDomain.get(p.domain) : undefined);
      if (hit) out[p.id] = hit;
    }
    return out;
  }

  /**
   * Add directory listings as companies. Dedupes by earlier link, then website
   * domain, then same name in the same city; existing companies only get their
   * empty fields filled.
   */
  async addFromDirectory(
    places: { id: string; name: string; category: string | null; domain: string | null; phone: string | null; street: string | null; city: string | null; state: string | null; postal_code: string | null; industry: string }[],
    actor: Actor,
    viewer?: ViewerScope,
  ): Promise<{ place_id: string; company_id: string; created: boolean }[]> {
    const results: { place_id: string; company_id: string; created: boolean }[] = [];
    const ownerOnly = this.isOwnerOnly(viewer);
    const assignOwner = this.getVisibilityModeSync() === "owner_only";
    this.ctx.storage.transactionSync(() => {
      for (const p of places) {
        const data: Values = {
          name: p.name,
          domain: p.domain,
          industry: p.industry,
          phone: p.phone,
          street: p.street,
          city: p.city,
          state: p.state,
          postal_code: p.postal_code,
          ...(assignOwner ? { owner_id: actor.id } : {}),
        };
        const linked = this.sql
          .exec(
            `SELECT c.id, c.owner_id FROM import_map m JOIN companies c ON c.id = m.object_id AND c.deleted_at IS NULL
             WHERE m.source = 'directory' AND m.object_type = 'companies' AND m.external_id = ?`,
            p.id,
          )
          .toArray()[0];
        const existing =
          linked ??
          (p.domain ? this.sql.exec(`SELECT id, owner_id FROM companies WHERE domain = ? AND deleted_at IS NULL`, p.domain).toArray()[0] : undefined) ??
          (p.city
            ? this.sql.exec(`SELECT id, owner_id FROM companies WHERE lower(name) = lower(?) AND lower(coalesce(city, '')) = lower(?) AND deleted_at IS NULL LIMIT 1`, p.name, p.city).toArray()[0]
            : undefined);
        let id: string;
        if (existing) {
          // Never mutate or disclose a company owned by another rep in owner-only mode.
          if (ownerOnly && existing.owner_id !== viewer!.userId) continue;
          id = existing.id as string;
          const { name: _n, owner_id: _o, ...rest } = data;
          this.fillEmpty("companies", id, rest, actor);
        } else {
          id = this.insertRecord("companies", data, actor, viewer);
        }
        this.sql.exec(`INSERT OR REPLACE INTO import_map (source, object_type, external_id, object_id) VALUES ('directory', 'companies', ?, ?)`, p.id, id);
        results.push({ place_id: p.id, company_id: id, created: !existing });
      }
    });
    if (results.length) this.broadcast({ type: "change", object_type: "companies", id: null, op: "create", actor_id: actor.id });
    return results;
  }

  // ---------------------------------------------------------------- public records

  /** Name and state to search public records with. */
  async companyIdentity(id: string, viewer?: ViewerScope): Promise<{ name: string; state: string | null } | null> {
    const co = this.sql.exec(`SELECT * FROM companies WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0];
    if (!co) return null;
    this.assertVisibleTo("companies", co, viewer);
    return { name: co.name as string, state: (co.state as string) ?? null };
  }

  /**
   * Link a public record (SEC filer, nonprofit, federal contractor) to a
   * company, or unlink one with record = null. Empty company fields become
   * suggestions; nothing a person entered is overwritten.
   */
  async setPublicRecord(id: string, source: string, record: Values | null, actor: { id: string }, viewer?: ViewerScope): Promise<number> {
    let added = 0;
    let found = false;
    this.ctx.storage.transactionSync(() => {
      const co = this.sql.exec(`SELECT * FROM companies WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0];
      if (!co) return;
      this.assertVisibleTo("companies", co, viewer);
      found = true;
      const now = Date.now();
      const all = (co.public_records ? JSON.parse(co.public_records as string) : {}) as Record<string, Values>;
      if (record) all[source] = record;
      else delete all[source];
      this.sql.exec(
        `UPDATE companies SET public_records = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
        Object.keys(all).length ? JSON.stringify(all) : null, now, id,
      );
      this.sql.exec(
        `DELETE FROM suggestions WHERE object_type = 'companies' AND object_id = ? AND status = 'open' AND json_extract(payload, '$.source') = ?`,
        id, source,
      );
      this.event("updated", "companies", id, actor.id, { public_records: { [source]: record ? { id: record.id, name: record.name } : null } });
      if (!record) return;
      for (const [field, value] of Object.entries((record.fill ?? {}) as Record<string, unknown>)) {
        if (typeof value !== "string" || !value.trim() || (co[field] !== null && co[field] !== "")) continue;
        this.sql.exec(
          `INSERT INTO suggestions (id, activity_id, object_type, object_id, kind, payload, created_at) VALUES (?, NULL, 'companies', ?, 'update_field', ?, ?)`,
          ulid(), id, JSON.stringify({ field, value: value.trim(), source }), now,
        );
        added++;
      }
    });
    if (!found) throw new AppError("not_found", "Company not found");
    this.broadcast({ type: "change", object_type: "companies", id, op: "update", actor_id: actor.id });
    return added;
  }

  // ---------------------------------------------------------------- enrichment

  /**
   * Automatic lookups are capped per workspace per day, so importing thousands
   * of companies doesn't fire thousands of fetches, renders and AI calls.
   * "Look up" on a company page still works past the cap.
   */
  takeEnrichBudget(): boolean {
    const key = `enrich_budget:${new Date().toISOString().slice(0, 10)}`;
    const used = Number(this.sql.exec(`SELECT value FROM meta WHERE key = ?`, key).toArray()[0]?.value ?? 0);
    if (used >= AUTO_ENRICH_PER_DAY) return false;
    this.sql.exec(`DELETE FROM meta WHERE key LIKE 'enrich_budget:%' AND key <> ?`, key);
    this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`, key, String(used + 1));
    return true;
  }

  async companyDomain(id: string): Promise<string | null> {
    return (this.sql.exec(`SELECT domain FROM companies WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0]?.domain as string) ?? null;
  }

  /**
   * Store what the website says about a company, and suggest it for fields
   * that are still empty. Never overwrites anything a person entered.
   */
  async applyEnrichment(id: string, result: { ok: true; profile: Values } | { ok: false; reason: string }, expectedDomain: string): Promise<number> {
    let added = 0;
    this.ctx.storage.transactionSync(() => {
      const co = this.sql.exec(`SELECT * FROM companies WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0];
      // The domain changed while we were fetching: that lookup is stale.
      if (!co || co.domain !== expectedDomain) return;
      const now = Date.now();
      const stored = result.ok ? result.profile : { error: result.reason, fetched_at: now };
      this.sql.exec(`UPDATE companies SET enrichment = ?, enriched_at = ? WHERE id = ?`, JSON.stringify(stored), now, id);
      // Replace earlier website suggestions rather than piling them up.
      this.sql.exec(
        `DELETE FROM suggestions WHERE object_type = 'companies' AND object_id = ? AND status = 'open' AND json_extract(payload, '$.source') = 'website'`,
        id,
      );
      if (!result.ok) return;
      const p = result.profile;
      const suggest = (field: string, value: unknown) => {
        if (typeof value !== "string" || !value.trim() || (co[field] !== null && co[field] !== "")) return;
        this.sql.exec(
          `INSERT INTO suggestions (id, activity_id, object_type, object_id, kind, payload, created_at) VALUES (?, NULL, 'companies', ?, 'update_field', ?, ?)`,
          ulid(), id, JSON.stringify({ field, value: value.trim(), source: "website" }), now,
        );
        added++;
      };
      suggest("description", p.description);
      suggest("industry", p.industry);
      suggest("size", p.size);
      // Names made up from an email domain ("Globex" for globex.com) can be replaced by the real one.
      const label = String(co.domain).split(".").slice(-2, -1)[0] ?? "";
      const autoName = label.charAt(0).toUpperCase() + label.slice(1);
      const realName = typeof p.name === "string" ? p.name.trim() : "";
      if (co.name === autoName && realName && realName !== co.name && realName.length <= 80 && realName.toLowerCase().includes(label.toLowerCase())) {
        this.sql.exec(
          `INSERT INTO suggestions (id, activity_id, object_type, object_id, kind, payload, created_at) VALUES (?, NULL, 'companies', ?, 'update_field', ?, ?)`,
          ulid(), id, JSON.stringify({ field: "name", value: realName, source: "website" }), now,
        );
        added++;
      }
    });
    this.broadcast({ type: "change", object_type: "companies", id, op: "update", actor_id: null });
    return added;
  }

  // ---------------------------------------------------------------- reports

  /** Everything a report can use: objects, fields (with stage names), and the currencies in use. */
  async reportCatalog(): Promise<{ catalog: ReportObjectInfo[]; currencies: string[] }> {
    const catalog = buildCatalog({
      fieldDefs: this.rows(`SELECT object_type, key, label, type, options FROM field_defs ORDER BY position`) as never,
      objects: this.rows(`SELECT id, plural FROM object_defs WHERE deleted_at IS NULL ORDER BY position`) as never,
    });
    const deals = catalog.find((o) => o.key === "deals")!;
    const stage = deals.fields.find((f) => f.key === "stage")!;
    stage.values = [...new Set(this.rows(`SELECT s.name FROM stages s JOIN pipelines p ON p.id = s.pipeline_id ORDER BY p.position, s.position`).map((r) => r.name as string))];
    deals.fields.find((f) => f.key === "pipeline")!.values = this.rows(`SELECT name FROM pipelines ORDER BY position`).map((r) => r.name as string);
    const currencies = this.rows(`SELECT currency FROM deals WHERE deleted_at IS NULL GROUP BY currency ORDER BY count(*) DESC`).map((r) => r.currency as string);
    return { catalog, currencies };
  }

  async runReport(spec: ReportSpec, userId: string, now = Date.now(), viewer?: ViewerScope): Promise<Values> {
    const { catalog, currencies } = await this.reportCatalog();
    let compiled;
    try {
      compiled = compileReport(spec, catalog, { now, userId, defaultCurrency: currencies[0] ?? "USD", ownerOnly: this.isOwnerOnly(viewer) });
    } catch (err) {
      throw new AppError("validation", (err as Error).message);
    }
    const total = this.sql.exec(compiled.total.sql, ...compiled.total.args).one();
    let rows: Values[] = [];
    let truncated = false;
    if (compiled.grouped) {
      rows = this.sql.exec(compiled.grouped.sql, ...compiled.grouped.args).toArray().map((r) => ({ label: r.label, value: r.value ?? 0, count: r.n }));
      truncated = rows.length > spec.limit;
      rows = rows.slice(0, spec.limit);
    }
    return {
      rows,
      total: { value: total.value ?? 0, count: total.n },
      truncated,
      value_type: compiled.value_type,
      label_type: compiled.label_type,
      currency: compiled.currency,
      currencies,
    };
  }

  async listReports(): Promise<Values[]> {
    return this.rows(`SELECT * FROM reports ORDER BY lower(name)`).map((r) => ({ ...r, spec: JSON.parse(r.spec as string) }));
  }

  async saveReport(input: { name: string; spec: ReportSpec }, actor: Actor, id?: string): Promise<Values> {
    const now = Date.now();
    const rid = id ?? ulid();
    if (id) {
      const res = this.sql.exec(`UPDATE reports SET name = ?, spec = ?, updated_at = ? WHERE id = ?`, input.name, JSON.stringify(input.spec), now, id);
      if (res.rowsWritten === 0) throw new AppError("not_found", "Report not found");
    } else {
      if ((this.sql.exec(`SELECT count(*) AS n FROM reports`).one().n as number) >= 500) throw new AppError("validation", "Up to 500 saved reports per workspace");
      this.sql.exec(
        `INSERT INTO reports (id, name, spec, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
        rid, input.name, JSON.stringify(input.spec), actor.id, now, now,
      );
    }
    this.broadcast({ type: "change", object_type: "reports", id: rid, op: id ? "update" : "create", actor_id: actor.id });
    return (await this.listReports()).find((r) => r.id === rid)!;
  }

  async getReport(id: string): Promise<Values | null> {
    const r = this.rows(`SELECT * FROM reports WHERE id = ?`, id)[0];
    return r ? { ...r, spec: JSON.parse(r.spec as string) } : null;
  }

  async deleteReport(id: string, actor: Actor): Promise<void> {
    if (this.sql.exec(`DELETE FROM reports WHERE id = ?`, id).rowsWritten === 0) throw new AppError("not_found", "Report not found");
    this.broadcast({ type: "change", object_type: "reports", id, op: "delete", actor_id: actor.id });
  }

  // ---------------------------------------------------------------- Phase 3: intelligence

  /** Plain-text context for an AI summary, plus a cache key that changes when the record or its timeline does. */
  async summaryContext(type: "people" | "companies" | "deals", id: string, viewer?: ViewerScope): Promise<{ key: string; context: string; cached: Values | null }> {
    const r = (await this.get(type, id, viewer)) as Values & { related: Values };
    const acts = this.rows(
      `SELECT a.type, a.subject, a.body, a.direction, a.occurred_at, a.id FROM activity_links l JOIN activities a ON a.id = l.activity_id
       WHERE l.object_type = ? AND l.object_id = ? AND a.deleted_at IS NULL ORDER BY l.occurred_at DESC LIMIT 30`,
      type,
      id,
    );
    // Owner-only members see fewer related records, so their summary is cached separately.
    const scope = this.isOwnerOnly(viewer) ? `u:${viewer!.userId}` : "all";
    const key = `summary:${type}:${id}:v${r.version}:${acts[0]?.id ?? "none"}:${scope}:f2`;
    const hit = this.sql.exec(`SELECT value FROM ai_cache WHERE key = ?`, key).toArray()[0];
    const day = (t: unknown) => new Date(Number(t)).toISOString().slice(0, 10);
    const formatAmount = (minor: unknown, currency: unknown) => {
      if (minor == null) return "unknown";
      const code = typeof currency === "string" && /^[A-Z]{3}$/.test(currency) ? currency : "USD";
      const major = Number(minor) / 100;
      try {
        return `${new Intl.NumberFormat("en-US", { style: "currency", currency: code }).format(major)} (${code})`;
      } catch {
        return `${major.toFixed(2)} ${code}`;
      }
    };
    const lines: string[] = [`Today is ${day(Date.now())}.`, `Record type: ${type}`];
    const fields = Object.entries(r).filter(
      ([k, v]) =>
        v !== null &&
        v !== "" &&
        ![
          "related",
          "custom",
          "id",
          "version",
          "created_by",
          "deleted_at",
          "pipeline_id",
          "stage_id",
          "company_id",
          "person_id",
          "owner_id",
          "amount_minor",
          "currency",
          "position",
        ].includes(k),
    );
    for (const [k, v] of fields) lines.push(`${k}: ${k.endsWith("_at") && typeof v === "number" ? day(v) : String(v).slice(0, 300)}`);
    if (type === "deals") lines.push(`amount: ${formatAmount(r.amount_minor, r.currency)}`);
    for (const [k, v] of Object.entries((r.custom as Values) ?? {})) lines.push(`custom ${k}: ${String(v).slice(0, 200)}`);
    const rel = r.related as { people?: Values[]; deals?: Values[]; tasks?: Values[] };
    if (rel.people?.length) lines.push(`People: ${rel.people.slice(0, 15).map((p) => `${p.first_name} ${p.last_name ?? ""} (${p.title ?? "no title"})`).join("; ")}`);
    if (rel.deals?.length)
      lines.push(
        `Deals: ${rel.deals
          .slice(0, 10)
          .map((d) => `${d.name} [${d.stage_name}${d.amount_minor != null ? `, ${formatAmount(d.amount_minor, d.currency)}` : ""}]`)
          .join("; ")}`,
      );
    if (rel.tasks?.length) lines.push(`Tasks: ${rel.tasks.slice(0, 10).map((t) => `${t.title} (${t.done_at ? "done" : t.due_at ? `due ${day(t.due_at)}` : "open"})`).join("; ")}`);
    lines.push("", "Timeline (newest first):");
    let budget = 9000;
    for (const a of acts) {
      const entry = `- ${day(a.occurred_at)} ${a.type}${a.direction ? ` (${a.direction})` : ""}: ${a.subject ?? ""} ${String(a.body ?? "").replace(/\s+/g, " ").slice(0, 900)}`;
      if ((budget -= entry.length) < 0) break;
      lines.push(entry);
    }
    return { key, context: lines.join("\n"), cached: hit ? JSON.parse(hit.value as string) : null };
  }

  /**
   * Remove a record's cached AI summaries. Keys start `summary:<type>:<id>:`; a key range uses
   * the primary key where LIKE (case-insensitive) would read the whole cache.
   */
  private dropCachedSummaries(type: string, id: string): void {
    const prefix = `summary:${type}:${id}:`;
    // ';' sorts right after ':', so [prefix, ...;) is exactly the keys that start with the prefix.
    this.sql.exec(`DELETE FROM ai_cache WHERE key >= ? AND key < ?`, prefix, `${prefix.slice(0, -1)};`);
  }

  async putCache(key: string, value: Values): Promise<void> {
    // Entries older than 30 days are removed by the nightly prune, not on every write.
    this.sql.exec(`INSERT OR REPLACE INTO ai_cache (key, value, created_at) VALUES (?, ?, ?)`, key, JSON.stringify(value), Date.now());
  }

  /** Text and participants of an activity, for embedding and extraction. */
  async activityForAi(id: string): Promise<{ id: string; type: string; subject: string; body: string; participants: { id: string; email: string | null }[] } | null> {
    const a = this.sql.exec(`SELECT * FROM activities WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0];
    if (!a) return null;
    const people = this.rows(
      `SELECT p.id, p.email FROM activity_links l JOIN people p ON p.id = l.object_id WHERE l.activity_id = ? AND l.object_type = 'people' AND p.deleted_at IS NULL`,
      id,
    ) as { id: string; email: string | null }[];
    return { id, type: a.type as string, subject: (a.subject as string) ?? "", body: (a.body as string) ?? "", participants: people };
  }

  /** Store AI suggestions. Field updates are only suggested for fields that are currently empty. */
  async addSuggestions(activityId: string, ex: { contacts: { email: string; title?: string | null; phone?: string | null }[]; tasks: { title: string; due_in_days?: number | null }[] }): Promise<number> {
    let added = 0;
    this.ctx.storage.transactionSync(() => {
      // A redelivered job must not add the same suggestions twice.
      if (this.sql.exec(`SELECT 1 FROM suggestions WHERE activity_id = ? LIMIT 1`, activityId).toArray().length) return;
      const now = Date.now();
      const insert = (objectType: string, objectId: string, kind: string, payload: Values) => {
        this.sql.exec(
          `INSERT INTO suggestions (id, activity_id, object_type, object_id, kind, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ulid(), activityId, objectType, objectId, kind, JSON.stringify(payload), now,
        );
        added++;
      };
      for (const c of ex.contacts) {
        const p = this.sql.exec(`SELECT id, title, phone FROM people WHERE email = ? AND deleted_at IS NULL`, c.email).toArray()[0];
        if (!p) continue;
        if (c.title && !p.title) insert("people", p.id as string, "update_field", { field: "title", value: c.title });
        if (c.phone && !p.phone) insert("people", p.id as string, "update_field", { field: "phone", value: c.phone });
      }
      // Tasks attach to the email's deal if it has one, else its first person.
      const target =
        this.sql.exec(`SELECT object_type, object_id FROM activity_links WHERE activity_id = ? AND object_type IN ('deals', 'people')
                       ORDER BY CASE object_type WHEN 'deals' THEN 0 ELSE 1 END LIMIT 1`, activityId).toArray()[0];
      if (target) for (const t of ex.tasks) insert(target.object_type as string, target.object_id as string, "create_task", { title: t.title, due_in_days: t.due_in_days ?? null });
    });
    if (added) this.broadcast({ type: "change", object_type: "activities", id: activityId, op: "update", actor_id: null });
    return added;
  }

  async listSuggestions(type: string, id: string, viewer?: ViewerScope): Promise<Values[]> {
    if (viewer && (type === "people" || type === "companies" || type === "deals")) assertRecordVisibleTo(this.sql, type, id, viewer);
    return this.rows(`SELECT * FROM suggestions WHERE object_type = ? AND object_id = ? AND status = 'open' ORDER BY created_at DESC LIMIT 20`, type, id).map((r) => ({
      ...r,
      payload: JSON.parse(r.payload as string),
    }));
  }

  async resolveSuggestion(id: string, accept: boolean, actor: Actor, viewer?: ViewerScope): Promise<void> {
    const s = this.sql.exec(`SELECT * FROM suggestions WHERE id = ? AND status = 'open'`, id).toArray()[0];
    if (!s) throw new AppError("not_found", "Suggestion not found or already handled");
    // Owner-only mode: only for records this person can see (same answer as a missing one).
    if (this.isOwnerOnly(viewer)) {
      const rec = ["people", "companies", "deals"].includes(s.object_type as string)
        ? this.sql.exec(`SELECT * FROM ${s.object_type as ObjectType} WHERE id = ?`, s.object_id).toArray()[0]
        : undefined;
      if (!rec || (s.object_type === "tasks" ? rec.assignee_id : rec.owner_id) !== viewer!.userId) {
        throw new AppError("not_found", "Suggestion not found or already handled");
      }
    }
    const payload = JSON.parse(s.payload as string);
    if (accept) {
      if (s.kind === "update_field") {
        await this.update(s.object_type as ObjectType, s.object_id as string, { [payload.field]: payload.value }, actor, undefined, viewer);
      } else {
        this.ctx.storage.transactionSync(() =>
          this.insertRecord(
            "tasks",
            {
              title: payload.title,
              due_at: payload.due_in_days == null ? null : Date.now() + payload.due_in_days * DAY,
              assignee_id: actor.id.includes(":") ? null : actor.id,
              related_type: s.object_type,
              related_id: s.object_id,
            },
            actor,
          ),
        );
        this.broadcast({ type: "change", object_type: "tasks", id: null, op: "create", actor_id: actor.id });
      }
    }
    this.sql.exec(`UPDATE suggestions SET status = ?, resolved_by = ?, resolved_at = ? WHERE id = ?`, accept ? "accepted" : "dismissed", actor.id, Date.now(), id);
  }

  /** Map activity ids (from vector search) to the records they belong to, newest-relevance order preserved. */
  async resolveActivities(ids: string[]): Promise<Values[]> {
    if (!ids.length) return [];
    const rows = this.rows(
      `SELECT a.id, a.type, a.subject, substr(a.body, 1, 200) AS snippet,
         (SELECT l.object_type || ':' || l.object_id FROM activity_links l WHERE l.activity_id = a.id
          ORDER BY CASE l.object_type WHEN 'deals' THEN 0 WHEN 'people' THEN 1 ELSE 2 END LIMIT 1) AS target
       FROM activities a WHERE a.deleted_at IS NULL AND a.id IN (${ids.map(() => "?").join(",")})`,
      ...ids,
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((i) => byId.get(i)).filter(Boolean) as Values[];
  }

  /** Pipeline, forecast, win-rate and activity numbers for the dashboard (one currency at a time). */
  async dashboard(opts: { pipeline_id?: string; owner_id?: string; currency?: string }, now = Date.now(), viewer?: ViewerScope): Promise<Values> {
    // Owner-only mode: a member's dashboard covers their own deals, whatever owner filter was asked for.
    const ownerOnly = this.isOwnerOnly(viewer);
    if (ownerOnly) opts = { ...opts, owner_id: viewer!.userId };
    // Every change to CRM data appends an event, so the highest event number
    // tells us whether a cached answer is still right. The hour is in the key
    // because the time windows (months, last 30/90 days) move with the clock.
    const key = JSON.stringify([opts.pipeline_id ?? null, opts.owner_id ?? null, opts.currency ?? null, ownerOnly, Math.floor(now / 3_600_000)]);
    const seq = Number(this.sql.exec(`SELECT coalesce(max(seq), 0) AS s FROM events`).one().s);
    const hit = this.dashboardCache.get(key);
    if (hit && hit.seq === seq) return hit.value;
    const value = this.computeDashboard(opts, now, ownerOnly);
    if (this.dashboardCache.size >= 50) this.dashboardCache.clear();
    this.dashboardCache.set(key, { seq, value });
    return value;
  }

  /** How many dashboard answers are currently cached (for tests). */
  async dashboardCacheSize(): Promise<number> {
    return this.dashboardCache.size;
  }

  private computeDashboard(opts: { pipeline_id?: string; owner_id?: string; currency?: string }, now: number, ownerOnly = false): Values {
    const pipeline = opts.pipeline_id ?? (this.sql.exec(`SELECT id FROM pipelines ORDER BY position LIMIT 1`).toArray()[0]?.id as string);
    const currencies = this.rows(`SELECT currency, count(*) AS n FROM deals WHERE deleted_at IS NULL GROUP BY currency ORDER BY n DESC`);
    const currency = opts.currency ?? (currencies[0]?.currency as string) ?? "USD";
    const ownerSql = opts.owner_id ? "AND d.owner_id = ?" : "";
    const ownerArg = opts.owner_id ? [opts.owner_id] : [];
    const month = (offset: number) => {
      const d = new Date(now);
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() + offset);
      return d.toISOString().slice(0, 7);
    };
    const by_stage = this.rows(
      `SELECT s.id, s.name, s.kind, s.probability, count(d.id) AS count,
         coalesce(sum(CASE WHEN d.currency = ? THEN d.amount_minor END), 0) AS amount,
         coalesce(sum(CASE WHEN d.currency = ? THEN d.amount_minor * s.probability / 100.0 END), 0) AS weighted
       FROM stages s LEFT JOIN deals d ON d.pipeline_id = s.pipeline_id AND d.stage_id = s.id AND d.deleted_at IS NULL ${ownerSql}
       WHERE s.pipeline_id = ? GROUP BY s.id ORDER BY s.position`,
      currency, currency, ...ownerArg, pipeline,
    );
    const forecastRows = this.rows(
      `SELECT substr(d.close_date, 1, 7) AS month, count(*) AS count, coalesce(sum(d.amount_minor), 0) AS amount,
         coalesce(sum(d.amount_minor * s.probability / 100.0), 0) AS weighted
       FROM deals d JOIN stages s ON s.id = d.stage_id
       WHERE d.deleted_at IS NULL AND s.kind = 'open' AND d.currency = ? AND d.pipeline_id = ?
         AND d.close_date >= ? AND d.close_date < ? ${ownerSql}
       GROUP BY month`,
      // A date range (not substr) so deals_currency_close can find the six months directly.
      currency, pipeline, `${month(0)}-01`, `${month(6)}-01`, ...ownerArg,
    );
    const wonRows = this.rows(
      `SELECT strftime('%Y-%m', d.closed_at / 1000, 'unixepoch') AS month, count(*) AS count, coalesce(sum(d.amount_minor), 0) AS amount
       FROM deals d JOIN stages s ON s.id = d.stage_id
       WHERE d.deleted_at IS NULL AND s.kind = 'won' AND d.currency = ? AND d.pipeline_id = ? AND d.closed_at >= ? ${ownerSql}
       GROUP BY month`,
      currency, pipeline, Date.parse(`${month(-5)}-01T00:00:00Z`), ...ownerArg,
    );
    const since = now - 90 * DAY;
    const outcome = this.sql
      .exec(
        `SELECT sum(s.kind = 'won') AS won, sum(s.kind = 'lost') AS lost,
           avg(CASE WHEN s.kind = 'won' AND d.currency = ? THEN d.amount_minor END) AS avg_won,
           avg(CASE WHEN s.kind = 'won' THEN (d.closed_at - d.created_at) / 86400000.0 END) AS avg_cycle_days
         FROM deals d JOIN stages s ON s.id = d.stage_id
         WHERE d.deleted_at IS NULL AND d.pipeline_id = ? AND s.kind <> 'open' AND d.closed_at >= ? ${ownerSql}`,
        currency, pipeline, since, ...ownerArg,
      )
      .one();
    const activity = this.rows(
      `SELECT date(occurred_at / 1000, 'unixepoch') AS day, type, count(*) AS count FROM activities
       WHERE deleted_at IS NULL AND type <> 'system' AND occurred_at >= ? ${opts.owner_id ? "AND actor_id = ?" : ""}
       GROUP BY day, type ORDER BY day`,
      now - 30 * DAY, ...ownerArg,
    );
    const at_risk = this.withCounts("deals", this.rows(`${BASE_SELECT.deals} WHERE t.deleted_at IS NULL AND s.kind = 'open' AND t.pipeline_id = ? ${opts.owner_id ? "AND t.owner_id = ?" : ""} ORDER BY t.amount_minor DESC LIMIT 200`, pipeline, ...ownerArg));
    const lost_reasons = this.rows(
      `SELECT coalesce(nullif(trim(d.lost_reason), ''), 'Unspecified') AS reason,
         count(*) AS count,
         coalesce(sum(CASE WHEN d.currency = ? THEN d.amount_minor END), 0) AS amount
       FROM deals d JOIN stages s ON s.id = d.stage_id
       WHERE d.deleted_at IS NULL AND d.pipeline_id = ? AND s.kind = 'lost' AND coalesce(d.closed_at, d.stage_changed_at, d.updated_at) >= ? ${ownerSql}
       GROUP BY reason ORDER BY count DESC, amount DESC LIMIT 12`,
      currency,
      pipeline,
      since,
      ...ownerArg,
    );
    const goals = this.computeGoalsProgress(currency, opts.owner_id ?? null, now, ownerOnly);
    const won = Number(outcome.won ?? 0);
    const lost = Number(outcome.lost ?? 0);
    return {
      currency,
      currencies: currencies.map((c) => c.currency),
      pipeline_id: pipeline,
      by_stage,
      forecast: Array.from({ length: 6 }, (_, i) => month(i)).map((m) => forecastRows.find((r) => r.month === m) ?? { month: m, count: 0, amount: 0, weighted: 0 }),
      won_by_month: Array.from({ length: 6 }, (_, i) => month(i - 5)).map((m) => wonRows.find((r) => r.month === m) ?? { month: m, count: 0, amount: 0 }),
      win_rate: { won, lost, rate: won + lost ? won / (won + lost) : null, avg_won: outcome.avg_won, avg_cycle_days: outcome.avg_cycle_days },
      activity,
      open_deals: at_risk,
      lost_reasons,
      goals,
    };
  }

  // ---------------------------------------------------------------- point-in-time recovery

  /**
   * Step 1 of rewinding this workspace: choose the point to return to. `to`
   * is a time within the last 30 days, or a bookmark from an earlier rewind
   * (to undo it). Nothing changes until `restart()`; the returned bookmark is
   * the state right now, which undoes the rewind.
   */
  async prepareRewind(to: number | string): Promise<{ undo_bookmark: string }> {
    const storage = this.ctx.storage;
    let target: string;
    try {
      target = typeof to === "number" ? await storage.getBookmarkForTime(to) : to;
      return { undo_bookmark: await storage.onNextSessionRestoreBookmark(target) };
    } catch (err) {
      if (/not supported|not implemented|local/i.test(String(err))) throw new AppError("unavailable", "Rewinding isn't available in local development");
      throw new AppError("validation", "That point in time can't be restored. Pick a time within the last 30 days.");
    }
  }

  /** Step 2: restart so the chosen point is loaded. The caller's request fails by design. */
  async restart(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) ws.close(4409, "Workspace restored to an earlier time");
    this.ctx.abort("rewind");
  }

  /**
   * Step 3, on the restored data: history that was waiting to be delivered
   * back then must not go out again now (webhooks, automations, lookups).
   */
  async afterRewind(actor: Actor, to: number | string): Promise<void> {
    this.sql.exec(`UPDATE events SET dispatched = 1 WHERE dispatched = 0`);
    this.sql.exec(`INSERT INTO events (type, object_type, object_id, actor_id, data, at, dispatched) VALUES ('rewound', 'workspace', NULL, ?, ?, ?, 1)`, actor.id, JSON.stringify({ to }), Date.now());
    this.broadcast({ type: "change", object_type: "activities", id: null, op: "update", actor_id: actor.id });
  }

  // ---------------------------------------------------------------- quotas and retention

  /**
   * Count one use of a daily-capped action. Returns false (and counts nothing)
   * once the workspace has reached `limit` for the current UTC day.
   */
  private takeDaily(name: keyof typeof DAILY_LIMITS, limit: number, now = Date.now()): boolean {
    const day = new Date(now).toISOString().slice(0, 10);
    const key = `quota:${day}:${name}`;
    const used = Number(this.sql.exec(`SELECT value FROM meta WHERE key = ?`, key).toArray()[0]?.value ?? 0);
    if (used >= limit) return false;
    this.sql.exec(`INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`, key);
    if (used === 0) this.sql.exec(`DELETE FROM meta WHERE key LIKE 'quota:%' AND key NOT LIKE ?`, `quota:${day}:%`);
    return true;
  }

  /** Who owns a per-person setting (booking link, report schedule), for owner-or-admin checks. */
  async ownerOf(kind: "booking_links" | "report_schedules", id: string): Promise<string | null> {
    const col = kind === "booking_links" ? "user_id" : "created_by";
    return (this.sql.exec(`SELECT ${col} AS owner FROM ${kind} WHERE id = ?`, id).toArray()[0]?.owner as string) ?? null;
  }

  /** Reserve one of today's uses of a capped action (outbound email, website lookups). */
  async reserveDaily(name: keyof typeof DAILY_LIMITS, limit: number = DAILY_LIMITS[name], now = Date.now()): Promise<boolean> {
    return this.takeDaily(name, limit, now);
  }

  /** Nightly housekeeping: drop history past its retention period. Returns rows removed per table. */
  async prune(now = Date.now()): Promise<Record<string, number>> {
    const del = (sql: string, ...args: SqlStorageValue[]) => this.sql.exec(sql, ...args).rowsWritten;
    const removed = {
      automation_runs: del(`DELETE FROM automation_runs WHERE at < ? AND status <> 'running'`, now - RETENTION_DAYS.automation_runs * DAY),
      suggestions: del(`DELETE FROM suggestions WHERE status <> 'open' AND resolved_at < ?`, now - RETENTION_DAYS.suggestions * DAY),
      events: del(`DELETE FROM events WHERE dispatched = 1 AND at < ?`, now - RETENTION_DAYS.events * DAY),
      ai_cache: del(`DELETE FROM ai_cache WHERE created_at < ?`, now - 30 * DAY),
      // Read notifications go after 30 days, unread ones after 90.
      notifications: del(`DELETE FROM notifications WHERE (read_at IS NOT NULL AND read_at < ?) OR created_at < ?`, now - 30 * DAY, now - 90 * DAY),
    };
    // Refresh the query planner's statistics for tables that changed a lot. Without them SQLite
    // guesses which index to use; with them it can tell a rare tag or owner from a common one.
    // SQLite keeps this cheap (it samples, and skips tables that haven't changed).
    try {
      this.sql.exec(`PRAGMA optimize`);
    } catch (e) {
      console.warn(JSON.stringify({ where: "prune", message: "PRAGMA optimize failed", error: String(e) }));
    }
    return removed;
  }

  private workspaceId(): string | null {
    return (this.sql.exec(`SELECT value FROM meta WHERE key = 'workspace_id'`).toArray()[0]?.value as string) ?? null;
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

  /** Disconnect a user (e.g. removed from the workspace) and revoke their private calendar feed. */
  async disconnectUser(userId: string): Promise<void> {
    this.sql.exec(`DELETE FROM calendar_tokens WHERE user_id = ?`, userId);
    for (const ws of this.ctx.getWebSockets(`user:${userId}`)) ws.close(4403, "Access revoked");
  }

  /** Record a workspace-level security or administrative event in the audit trail. */
  async logSecurityEvent(type: string, objectType: string, objectId: string | null, actorId: string | null, data: Values = {}): Promise<void> {
    this.sql.exec(
      `INSERT INTO events (type, object_type, object_id, actor_id, data, at, dispatched) VALUES (?, ?, ?, ?, ?, ?, 1)`,
      type,
      objectType,
      objectId,
      actorId,
      JSON.stringify(data),
      Date.now(),
    );
  }

  /**
   * Tell open tabs something changed. With `toUser`, only that person's tabs hear it (their own
   * notifications); those changes also leave the dashboard cache alone, since no CRM data moved.
   */
  private broadcast(event: ChangeEvent, toUser?: string) {
    // Every write path announces itself here, including ones that add no audit event (imports).
    if (!toUser) this.dashboardCache.clear();
    const msg = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets(toUser ? `user:${toUser}` : undefined)) {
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
    // Outbox: the event row commits with the change; the alarm delivers it later.
    // Scheduled after the current synchronous transaction finishes.
    if (!this.dispatchScheduled) {
      this.dispatchScheduled = true;
      this.ctx.waitUntil(
        Promise.resolve()
          .then(async () => {
            this.dispatchScheduled = false;
            if (this.wiped) return;
            const at = await this.ctx.storage.getAlarm();
            if (at === null) await this.ctx.storage.setAlarm(Date.now() + 200);
          })
          .catch((err) => console.error("schedule dispatch failed", err)),
      );
    }
  }

  private insertRecord(type: ObjectType, input: Values, actor: Actor, viewer?: ViewerScope): string {
    const values = this.prepareValues(type, input, null, viewer);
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
    this.event("created", type, id, actor.id, type === "records" ? { object_id: values.object_id } : {});
    this.index(type, id);
    return id;
  }

  /** Validate references, uniqueness and custom fields; returns DB-ready column values. */
  private prepareValues(type: ObjectType, input: Values, current: Row | null, viewer?: ViewerScope): Values {
    const values: Values = {};
    for (const col of WRITABLE[type]) {
      if (input[col] !== undefined) values[col] = input[col] ?? null;
    }
    if (type === "tasks" && input.done !== undefined) {
      values.done_at = input.done ? (current?.done_at ?? Date.now()) : null;
    }
    if (type === "records") {
      if (current && values.object_id !== undefined && values.object_id !== current.object_id) {
        throw new AppError("validation", "A record can't move to a different object type");
      }
      const def = this.sql
        .exec(`SELECT * FROM object_defs WHERE id = ? AND deleted_at IS NULL`, (current?.object_id ?? values.object_id ?? "") as string)
        .toArray()[0];
      if (!def) throw new AppError("validation", "Custom object not found");
      for (const [t, col] of Object.entries(RECORD_LINK_COL)) {
        if (values[col] && !def[`link_${t}`]) throw new AppError("validation", `${def.plural} can't be linked to ${t}`);
      }
    }
    if (HAS_CUSTOM[type] && input.custom !== undefined) {
      const scope = type === "records" ? ((current?.object_id ?? values.object_id) as string) : type;
      const merged = { ...(current ? JSON.parse(current.custom as string) : {}), ...this.validateCustom(scope, input.custom as Values) };
      for (const k of Object.keys(merged)) if (merged[k] === null) delete merged[k];
      values.custom = JSON.stringify(merged);
    }

    const merged = { ...(current ?? {}), ...values } as Row;
    const ownerOnly = this.isOwnerOnly(viewer);
    if (values.company_id) {
      this.assertExists("companies", values.company_id as string);
      if (ownerOnly && values.company_id !== current?.company_id) assertRecordVisibleTo(this.sql, "companies", values.company_id as string, viewer);
    }
    if (values.person_id) {
      this.assertExists("people", values.person_id as string);
      if (ownerOnly && values.person_id !== current?.person_id) assertRecordVisibleTo(this.sql, "people", values.person_id as string, viewer);
    }
    if (values.deal_id) {
      this.assertExists("deals", values.deal_id as string);
      if (ownerOnly && values.deal_id !== current?.deal_id) assertRecordVisibleTo(this.sql, "deals", values.deal_id as string, viewer);
    }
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
      if (ownerOnly && (merged.related_type !== current?.related_type || merged.related_id !== current?.related_id)) {
        assertRecordVisibleTo(this.sql, merged.related_type as ObjectType, merged.related_id as string, viewer);
      }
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

  /** Turn CSV text into typed custom-field values ("1,200" -> 1200, "yes" -> true, "build" -> "Build"). */
  private coerceCustom(scope: string, custom: Values): Values {
    const defs = new Map(this.rows(`SELECT * FROM field_defs WHERE object_type = ?`, scope).map((d) => [d.key as string, d]));
    const out: Values = {};
    for (const [k, raw] of Object.entries(custom)) {
      const def = defs.get(k);
      const v = typeof raw === "string" ? raw.trim() : raw;
      if (!def || v === "" || v == null) {
        out[k] = v;
        continue;
      }
      switch (def.type) {
        case "number": {
          const n = Number(String(v).replace(/[,$\s]/g, ""));
          out[k] = Number.isFinite(n) ? n : v;
          break;
        }
        case "checkbox":
          out[k] = /^(true|yes|y|1|x)$/i.test(String(v)) ? true : /^(false|no|n|0)$/i.test(String(v)) ? false : v;
          break;
        case "date": {
          const t = Date.parse(String(v));
          out[k] = /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : v;
          break;
        }
        case "select":
          out[k] = (def.options as unknown as string[]).find((o) => o.toLowerCase() === String(v).toLowerCase()) ?? v;
          break;
        default:
          out[k] = v;
      }
    }
    return out;
  }

  /** `scope` is a core object type or a custom object's id. */
  private validateCustom(type: string, custom: Values): Values {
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
    this.event("stage_changed", "deals", dealId, actorId, { from: fromId, to: toId, to_kind: to.kind });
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
    this.event("created", "activities", id, a.actor_id, { type: a.type, direction: a.direction ?? null });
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
  // ---------------------------------------------------------------- saved views

  async listViews(objectType: ObjectType, userId: string, objectId?: string | null): Promise<Values[]> {
    const rows = objectId
      ? this.rows(
          `SELECT * FROM saved_views WHERE object_type = ? AND object_id = ? AND (shared = 1 OR created_by = ?) ORDER BY name`,
          objectType,
          objectId,
          userId,
        )
      : this.rows(
          `SELECT * FROM saved_views WHERE object_type = ? AND object_id IS NULL AND (shared = 1 OR created_by = ?) ORDER BY name`,
          objectType,
          userId,
        );
    return rows.map((r) => ({ ...r, shared: Boolean(r.shared), config: typeof r.config === "string" ? JSON.parse(r.config) : r.config }));
  }

  async createView(input: z.infer<typeof savedViewInput>, actor: Actor): Promise<Values> {
    const id = ulid();
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO saved_views (id, object_type, object_id, name, config, shared, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.object_type,
      input.object_id ?? null,
      input.name,
      JSON.stringify(input.config ?? { filters: [] }),
      input.shared ? 1 : 0,
      actor.id,
      now,
      now,
    );
    const row = this.sql.exec(`SELECT * FROM saved_views WHERE id = ?`, id).one();
    return { ...row, shared: Boolean(row.shared), config: JSON.parse(row.config as string) };
  }

  async updateView(id: string, patch: z.infer<typeof savedViewPatch>, actor: Actor, isAdmin: boolean): Promise<Values> {
    const existing = this.sql.exec(`SELECT * FROM saved_views WHERE id = ?`, id).toArray()[0];
    if (!existing) throw new AppError("not_found", "View not found");
    if (existing.created_by !== actor.id && !isAdmin) throw new AppError("forbidden", "You can only edit your own saved views");
    this.sql.exec(
      `UPDATE saved_views SET name = ?, config = ?, shared = ?, updated_at = ? WHERE id = ?`,
      patch.name ?? existing.name,
      patch.config ? JSON.stringify(patch.config) : existing.config,
      patch.shared !== undefined ? (patch.shared ? 1 : 0) : existing.shared,
      Date.now(),
      id,
    );
    const row = this.sql.exec(`SELECT * FROM saved_views WHERE id = ?`, id).one();
    return { ...row, shared: Boolean(row.shared), config: JSON.parse(row.config as string) };
  }

  async deleteView(id: string, actor: Actor, isAdmin: boolean): Promise<void> {
    const existing = this.sql.exec(`SELECT created_by FROM saved_views WHERE id = ?`, id).toArray()[0];
    if (!existing) throw new AppError("not_found", "View not found");
    if (existing.created_by !== actor.id && !isAdmin) throw new AppError("forbidden", "You can only delete your own saved views");
    this.sql.exec(`DELETE FROM saved_views WHERE id = ?`, id);
  }

  // ---------------------------------------------------------------- bulk actions

  async bulkUpdate(type: ObjectType, ids: string[], patch: Values, actor: Actor, viewer?: ViewerScope): Promise<{ updated: number; failed: number }> {
    let updated = 0;
    let failed = 0;
    for (const id of ids) {
      try {
        await this.update(type, id, patch, actor, undefined, viewer);
        updated++;
      } catch {
        failed++;
      }
    }
    return { updated, failed };
  }

  async bulkDelete(type: ObjectType, ids: string[], actor: Actor, viewer?: ViewerScope): Promise<{ deleted: number; failed: number }> {
    let deleted = 0;
    let failed = 0;
    for (const id of ids) {
      try {
        await this.remove(type, id, actor, viewer);
        deleted++;
      } catch {
        failed++;
      }
    }
    return { deleted, failed };
  }

  // ---------------------------------------------------------------- email templates

  async listEmailTemplates(): Promise<Values[]> {
    return this.rows(`SELECT * FROM email_templates ORDER BY name ASC`);
  }

  async saveEmailTemplate(input: z.infer<typeof emailTemplateInput>, actor: Actor, id?: string): Promise<Values> {
    const now = Date.now();
    if (id) {
      const existing = this.sql.exec(`SELECT id FROM email_templates WHERE id = ?`, id).toArray()[0];
      if (!existing) throw new AppError("not_found", "Template not found");
      this.sql.exec(`UPDATE email_templates SET name = ?, subject = ?, body = ?, updated_at = ? WHERE id = ?`, input.name, input.subject, input.body, now, id);
      return this.sql.exec(`SELECT * FROM email_templates WHERE id = ?`, id).one();
    }
    const newId = ulid();
    this.sql.exec(
      `INSERT INTO email_templates (id, name, subject, body, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      newId,
      input.name,
      input.subject,
      input.body,
      actor.id,
      now,
      now,
    );
    return this.sql.exec(`SELECT * FROM email_templates WHERE id = ?`, newId).one();
  }

  async deleteEmailTemplate(id: string): Promise<void> {
    const r = this.sql.exec(`DELETE FROM email_templates WHERE id = ?`, id);
    if (r.rowsWritten === 0) throw new AppError("not_found", "Template not found");
  }

  // ---------------------------------------------------------------- shareable quotes

  async enableQuoteShare(id: string, actor: Actor): Promise<{ token: string; quote: Values }> {
    const q = this.sql.exec(`SELECT id, status FROM quotes WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0];
    if (!q) throw new AppError("not_found", "Quote not found");
    const token = randomToken(24);
    const hash = await sha256(token);
    this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      this.refreshQuote(id);
      this.sql.exec(`UPDATE quotes SET share_token_hash = ?, share_enabled = 1, updated_at = ? WHERE id = ?`, hash, now, id);
      this.event("updated", "quotes", id, actor.id, { share_enabled: true });
    });
    return { token, quote: await this.getQuote(id) };
  }

  async disableQuoteShare(id: string, actor: Actor): Promise<Values> {
    const q = this.sql.exec(`SELECT id FROM quotes WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0];
    if (!q) throw new AppError("not_found", "Quote not found");
    this.sql.exec(`UPDATE quotes SET share_token_hash = NULL, share_enabled = 0, updated_at = ? WHERE id = ?`, Date.now(), id);
    this.event("updated", "quotes", id, actor.id, { share_enabled: false });
    return this.getQuote(id);
  }

  async getPublicQuote(tokenHash: string): Promise<Values | null> {
    const q = this.rows(
      `SELECT q.id, q.number, q.revision_number, q.title, q.status, q.currency, q.valid_until, q.discount_bp, q.tax_bp, q.tax_label,
              q.subtotal_minor, q.discount_minor, q.tax_minor, q.total_minor, q.notes, q.terms, q.bill_to,
              q.sent_at, q.decided_at, q.accepted_by_name, q.accepted_note, q.signature_type, q.signature_data, q.signature_hash,
              q.updated_at, d.name AS deal_name
       FROM quotes q JOIN deals d ON d.id = q.deal_id
       WHERE q.share_token_hash = ? AND q.share_enabled = 1 AND q.deleted_at IS NULL`,
      tokenHash,
    )[0];
    if (!q) return null;
    const settings = await this.quoteSettings();
    const full = this.sql.exec(`SELECT id, valid_until, revision_group_id, revision_number FROM quotes WHERE id = ?`, q.id as string).one();
    const lines = this.rows(`SELECT id, name, description, quantity_milli, unit_price_minor, discount_bp, total_minor FROM quote_lines WHERE quote_id = ? ORDER BY position`, q.id as string);
    const bill = (q.bill_to ?? {}) as Record<string, unknown>;
    return {
      ...q,
      bill_to: { company_name: bill.company_name ?? null, person_name: bill.person_name ?? null, person_title: bill.person_title ?? null },
      seller: settings.seller,
      lines,
      // Why it can't be accepted any more (expired, replaced by a newer revision), or null.
      unavailable: q.status === "accepted" || q.status === "declined" ? null : this.publicQuoteBlock(full),
    };
  }

  /** A reason a customer can no longer accept this quote, or null if they can. */
  private publicQuoteBlock(q: Row): string | null {
    const today = latestDateOnEarth();
    if (q.valid_until && String(q.valid_until) < today) return "This quote has expired. Ask the sender for an updated quote.";
    if (q.revision_group_id) {
      const newer = this.sql
        .exec(`SELECT 1 FROM quotes WHERE revision_group_id = ? AND revision_number > ? AND deleted_at IS NULL LIMIT 1`, q.revision_group_id, q.revision_number ?? 1)
        .toArray()[0];
      if (newer) return "This quote has been replaced by a newer version. Ask the sender for the latest link.";
    }
    return null;
  }

  async decidePublicQuote(
    tokenHash: string,
    decision: "accepted" | "declined",
    info: {
      name: string;
      email?: string | null;
      note?: string | null;
      ip?: string | null;
      signature_type?: "typed" | "drawn" | null;
      signature_data?: string | null;
    },
  ): Promise<{ quote: Values; notify_user_id: string | null }> {
    const pre = this.sql
      .exec(`SELECT id, number, revision_number, total_minor, currency FROM quotes WHERE share_token_hash = ? AND share_enabled = 1 AND deleted_at IS NULL`, tokenHash)
      .toArray()[0];
    if (!pre) throw new AppError("not_found", "Quote link not found or expired");

    const now = Date.now();
    const sigType = decision === "accepted" ? (info.signature_type ?? "typed") : null;
    const sigData = decision === "accepted" ? (info.signature_data?.trim() || info.name) : null;
    const sigHash =
      decision === "accepted"
        ? await sha256(
            JSON.stringify({
              id: pre.id,
              number: pre.number,
              revision: pre.revision_number ?? 1,
              total_minor: pre.total_minor,
              currency: pre.currency,
              name: info.name,
              email: info.email || null,
              ip: info.ip || null,
              signature_type: sigType,
              decided_at: now,
            }),
          )
        : null;

    let quoteId = "";
    let notifyUserId: string | null = null;
    this.ctx.storage.transactionSync(() => {
      const q = this.sql
        .exec(`SELECT * FROM quotes WHERE share_token_hash = ? AND share_enabled = 1 AND deleted_at IS NULL`, tokenHash)
        .toArray()[0];
      if (!q) throw new AppError("not_found", "Quote link not found or expired");
      if (q.status === "accepted" || q.status === "declined") {
        throw new AppError("conflict", `This quote has already been ${q.status}`);
      }
      // An old link must not accept an outdated price: refuse expired quotes and ones a newer revision replaced.
      if (decision === "accepted") {
        const blocked = this.publicQuoteBlock(q);
        if (blocked) throw new AppError("conflict", blocked);
      }
      quoteId = q.id as string;
      const deal = this.sql.exec(`SELECT id, owner_id, amount_minor FROM deals WHERE id = ? AND deleted_at IS NULL`, q.deal_id).toArray()[0];
      notifyUserId = (deal?.owner_id as string | null) ?? (q.created_by as string | null) ?? null;
      this.sql.exec(
        `UPDATE quotes SET status = ?, decided_at = ?, accepted_by_name = ?, accepted_by_email = ?, accepted_note = ?, accepted_ip = ?, signature_type = ?, signature_data = ?, signature_hash = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
        decision,
        now,
        info.name,
        info.email || null,
        info.note || null,
        info.ip || null,
        sigType,
        sigData,
        sigHash,
        now,
        quoteId,
      );
      const amount = new Intl.NumberFormat("en-US", { style: "currency", currency: q.currency as string }).format((q.total_minor as number) / 100);
      if (decision === "accepted" && deal) {
        this.sql.exec(`UPDATE deals SET amount_minor = ?, currency = ?, updated_at = ?, version = version + 1 WHERE id = ?`, q.total_minor, q.currency, now, q.deal_id);
        this.event("updated", "deals", q.deal_id as string, null, { amount_minor: { from: deal.amount_minor, to: q.total_minor } });
      }
      const noteSuffix = info.note ? ` — "${info.note}"` : "";
      this.quoteActivity(quoteId, `Quote Q-${q.number} ${decision} online by ${info.name} (${amount})${noteSuffix}`, null);
      this.event(decision, "quotes", quoteId, null, { number: q.number, by: info.name, total_minor: q.total_minor, currency: q.currency, signature_hash: sigHash });
    });
    this.broadcast({ type: "change", object_type: "quotes", id: quoteId, op: "update", actor_id: null });
    const pub = await this.getPublicQuote(tokenHash);
    return { quote: pub!, notify_user_id: notifyUserId };
  }

  // ---------------------------------------------------------------- deal buying committee

  async addDealContact(dealId: string, personId: string, role: string, actor: Actor, viewer?: ViewerScope): Promise<Values[]> {
    this.ctx.storage.transactionSync(() => {
      assertRecordVisibleTo(this.sql, "deals", dealId, viewer);
      const person = this.sql.exec(`SELECT * FROM people WHERE id = ? AND deleted_at IS NULL`, personId).toArray()[0];
      if (!person) throw new AppError("validation", "Person not found");
      this.assertVisibleTo("people", person, viewer);
      this.sql.exec(
        `INSERT INTO deal_people (deal_id, person_id, role, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(deal_id, person_id) DO UPDATE SET role = excluded.role`,
        dealId,
        personId,
        role,
        Date.now(),
      );
      this.event("updated", "deals", dealId, actor.id, { contact_added: personId, role });
    });
    this.broadcast({ type: "change", object_type: "deals", id: dealId, op: "update", actor_id: actor.id });
    return this.rows(
      `SELECT dp.person_id AS id, dp.role, p.first_name, p.last_name, p.email, p.title, c.name AS company_name
       FROM deal_people dp JOIN people p ON p.id = dp.person_id LEFT JOIN companies c ON c.id = p.company_id
       WHERE dp.deal_id = ? AND p.deleted_at IS NULL ORDER BY dp.created_at ASC`,
      dealId,
    );
  }

  async removeDealContact(dealId: string, personId: string, actor: Actor, viewer?: ViewerScope): Promise<void> {
    assertRecordVisibleTo(this.sql, "deals", dealId, viewer);
    this.sql.exec(`DELETE FROM deal_people WHERE deal_id = ? AND person_id = ?`, dealId, personId);
    this.event("updated", "deals", dealId, actor.id, { contact_removed: personId });
    this.broadcast({ type: "change", object_type: "deals", id: dealId, op: "update", actor_id: actor.id });
  }

  // ---------------------------------------------------------------- attachments

  async listAttachments(objectType: "people" | "companies" | "deals" | "records", objectId: string, viewer?: ViewerScope): Promise<Values[]> {
    assertRecordVisibleTo(this.sql, objectType, objectId, viewer);
    return this.rows(
      `SELECT id, object_type, object_id, filename, content_type, size_bytes, uploaded_by, created_at FROM attachments WHERE object_type = ? AND object_id = ? ORDER BY created_at DESC`,
      objectType,
      objectId,
    );
  }

  async attachmentUsage(): Promise<{ used_bytes: number; quota_bytes: number; count: number }> {
    const row = this.sql.exec(`SELECT coalesce(sum(size_bytes), 0) AS used, count(*) AS cnt FROM attachments`).one();
    return { used_bytes: Number(row.used ?? 0), quota_bytes: 250 * 1024 * 1024, count: Number(row.cnt ?? 0) };
  }

  async addAttachment(
    input: { id: string; object_type: "people" | "companies" | "deals" | "records"; object_id: string; filename: string; content_type: string; size_bytes: number; r2_key: string },
    actor: Actor,
    viewer?: ViewerScope,
  ): Promise<Values> {
    assertRecordVisibleTo(this.sql, input.object_type, input.object_id, viewer);
    const quota = 250 * 1024 * 1024;
    const used = Number(this.sql.exec(`SELECT coalesce(sum(size_bytes), 0) AS used FROM attachments`).one().used ?? 0);
    if (used + input.size_bytes > quota) {
      throw new AppError("validation", "Workspace attachment storage limit (250 MB) reached. Delete older files first.");
    }
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO attachments (id, object_type, object_id, filename, content_type, size_bytes, r2_key, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.id,
      input.object_type,
      input.object_id,
      input.filename,
      input.content_type,
      input.size_bytes,
      input.r2_key,
      actor.id,
      now,
    );
    this.event("updated", input.object_type, input.object_id, actor.id, { attachment: input.filename });
    this.broadcast({ type: "change", object_type: input.object_type, id: input.object_id, op: "update", actor_id: actor.id });
    return { id: input.id, object_type: input.object_type, object_id: input.object_id, filename: input.filename, content_type: input.content_type, size_bytes: input.size_bytes, uploaded_by: actor.id, created_at: now };
  }

  async getAttachment(
    id: string,
    viewer?: ViewerScope,
  ): Promise<{ id: string; filename: string; content_type: string; size_bytes: number; r2_key: string; object_type: string; object_id: string } | null> {
    const row = this.sql.exec(`SELECT id, filename, content_type, size_bytes, r2_key, object_type, object_id FROM attachments WHERE id = ?`, id).toArray()[0];
    if (!row) return null;
    if (viewer && this.isOwnerOnly(viewer)) {
      assertRecordVisibleTo(this.sql, row.object_type as ObjectType, row.object_id as string, viewer, { allowDeleted: true });
    }
    return row as { id: string; filename: string; content_type: string; size_bytes: number; r2_key: string; object_type: string; object_id: string };
  }

  async deleteAttachment(id: string, actor: Actor, viewer?: ViewerScope): Promise<string | null> {
    const row = this.sql.exec(`SELECT r2_key, object_type, object_id FROM attachments WHERE id = ?`, id).toArray()[0];
    if (!row) throw new AppError("not_found", "Attachment not found");
    if (viewer && this.isOwnerOnly(viewer)) {
      assertRecordVisibleTo(this.sql, row.object_type as ObjectType, row.object_id as string, viewer, { allowDeleted: true });
    }
    this.sql.exec(`DELETE FROM attachments WHERE id = ?`, id);
    this.broadcast({ type: "change", object_type: row.object_type as ObjectType, id: row.object_id as string, op: "update", actor_id: actor.id });
    return row.r2_key as string;
  }

  // ---------------------------------------------------------------- web-to-lead forms

  async listLeadForms(): Promise<Values[]> {
    return this.rows(`SELECT id, name, token_preview, heading, description, submit_label, success_message, fields, create_deal, pipeline_id, stage_id, owner_id, enabled, submissions, created_at, updated_at FROM lead_forms ORDER BY created_at DESC`).map((r) => ({
      ...r,
      fields: typeof r.fields === "string" ? JSON.parse(r.fields) : r.fields,
      create_deal: Boolean(r.create_deal),
      enabled: Boolean(r.enabled),
    }));
  }

  async createLeadForm(input: z.infer<typeof leadFormInput>, actor: Actor): Promise<{ form: Values; token: string }> {
    const id = ulid();
    const token = randomToken(20);
    const hash = await sha256(token);
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO lead_forms (id, name, token_hash, token_preview, heading, description, submit_label, success_message, fields, create_deal, pipeline_id, stage_id, owner_id, enabled, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name,
      hash,
      token.slice(0, 8),
      input.heading,
      input.description,
      input.submit_label,
      input.success_message,
      JSON.stringify(input.fields ?? DEFAULT_FORM_FIELDS),
      input.create_deal ? 1 : 0,
      input.pipeline_id ?? null,
      input.stage_id ?? null,
      input.owner_id ?? null,
      input.enabled ? 1 : 0,
      actor.id,
      now,
      now,
    );
    const row = this.sql
      .exec(`SELECT id, name, token_preview, heading, description, submit_label, success_message, fields, create_deal, pipeline_id, stage_id, owner_id, enabled, submissions, created_at, updated_at FROM lead_forms WHERE id = ?`, id)
      .one();
    return {
      token,
      form: { ...row, fields: JSON.parse(row.fields as string), create_deal: Boolean(row.create_deal), enabled: Boolean(row.enabled) },
    };
  }

  async updateLeadForm(id: string, patch: z.infer<typeof leadFormPatch>): Promise<Values> {
    const existing = this.sql.exec(`SELECT * FROM lead_forms WHERE id = ?`, id).toArray()[0];
    if (!existing) throw new AppError("not_found", "Form not found");
    this.sql.exec(
      `UPDATE lead_forms SET name = ?, heading = ?, description = ?, submit_label = ?, success_message = ?, fields = ?, create_deal = ?, pipeline_id = ?, stage_id = ?, owner_id = ?, enabled = ?, updated_at = ? WHERE id = ?`,
      patch.name ?? existing.name,
      patch.heading ?? existing.heading,
      patch.description ?? existing.description,
      patch.submit_label ?? existing.submit_label,
      patch.success_message ?? existing.success_message,
      patch.fields ? JSON.stringify(patch.fields) : existing.fields,
      patch.create_deal !== undefined ? (patch.create_deal ? 1 : 0) : existing.create_deal,
      patch.pipeline_id !== undefined ? patch.pipeline_id : existing.pipeline_id,
      patch.stage_id !== undefined ? patch.stage_id : existing.stage_id,
      patch.owner_id !== undefined ? patch.owner_id : existing.owner_id,
      patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled,
      Date.now(),
      id,
    );
    const row = this.sql
      .exec(`SELECT id, name, token_preview, heading, description, submit_label, success_message, fields, create_deal, pipeline_id, stage_id, owner_id, enabled, submissions, created_at, updated_at FROM lead_forms WHERE id = ?`, id)
      .one();
    return { ...row, fields: JSON.parse(row.fields as string), create_deal: Boolean(row.create_deal), enabled: Boolean(row.enabled) };
  }

  async deleteLeadForm(id: string): Promise<void> {
    const r = this.sql.exec(`DELETE FROM lead_forms WHERE id = ?`, id);
    if (r.rowsWritten === 0) throw new AppError("not_found", "Form not found");
  }

  async getPublicLeadForm(tokenHash: string): Promise<Values | null> {
    const row = this.sql
      .exec(`SELECT id, name, heading, description, submit_label, success_message, fields, enabled FROM lead_forms WHERE token_hash = ? AND enabled = 1`, tokenHash)
      .toArray()[0];
    if (!row) return null;
    return { id: row.id, name: row.name, heading: row.heading, description: row.description, submit_label: row.submit_label, success_message: row.success_message, fields: JSON.parse(row.fields as string) };
  }

  async submitPublicLeadForm(
    tokenHash: string,
    values: Record<string, string>,
  ): Promise<{
    person_id: string;
    company_id: string | null;
    deal_id: string | null;
    success_message: string;
    notify_user_id: string | null;
    form_name: string;
    lead_name: string;
    lead_email: string | null;
  }> {
    const form = this.sql.exec(`SELECT * FROM lead_forms WHERE token_hash = ? AND enabled = 1`, tokenHash).toArray()[0];
    if (!form) throw new AppError("not_found", "Form not found");
    const fields = JSON.parse(form.fields as string) as { key: string; label: string; type: string; required?: boolean }[];
    for (const f of fields) {
      const v = (values[f.key] ?? "").trim();
      if (f.required && !v) throw new AppError("validation", `${f.label} is required`);
      if (f.type === "email" && v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new AppError("validation", `Enter a valid ${f.label.toLowerCase()}`);
    }

    const emailField = fields.find((f) => f.type === "email");
    const companyField = fields.find((f) => f.type === "company");
    const phoneField = fields.find((f) => f.type === "phone");
    const email = emailField ? (values[emailField.key] ?? "").trim().toLowerCase() || null : null;
    const companyName = companyField ? (values[companyField.key] ?? "").trim() || null : null;
    const phone = phoneField ? (values[phoneField.key] ?? "").trim() || null : null;
    const rawName = (values.name ?? values.full_name ?? values.first_name ?? "").trim();
    const [firstName, lastName] = rawName
      ? splitName(rawName, email ?? "lead@unknown")
      : email
        ? splitName(null, email)
        : ["New", "Lead"];
    const emailDomainForRoute = email && email.includes("@") ? email.split("@")[1] : null;
    let ownerId = (form.owner_id as string | null) ?? null;

    let companyId: string | null = null;
    let personId = "";
    let dealId: string | null = null;
    const now = Date.now();

    this.ctx.storage.transactionSync(() => {
      if (!ownerId) {
        ownerId = this.pickRoutedOwner("forms", {
          ...values,
          email,
          domain: emailDomainForRoute,
          company: companyName,
          name: rawName,
          source: form.name,
        });
      }
      // 1. Find or create Company
      const emailDomain = email && !FREEMAIL.has(email.split("@")[1] ?? "") ? email.split("@")[1] : null;
      if (emailDomain) {
        const existingCo = this.sql.exec(`SELECT id FROM companies WHERE domain = ? AND deleted_at IS NULL`, emailDomain).toArray()[0];
        if (existingCo) companyId = existingCo.id as string;
      }
      if (!companyId && companyName) {
        const existingByName = this.sql.exec(`SELECT id FROM companies WHERE lower(name) = lower(?) AND deleted_at IS NULL`, companyName).toArray()[0];
        if (existingByName) companyId = existingByName.id as string;
      }
      if (!companyId && (companyName || emailDomain)) {
        companyId = ulid();
        const coName = companyName || emailDomain!;
        this.sql.exec(
          `INSERT INTO companies (id, name, domain, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
          companyId,
          coName,
          emailDomain,
          ownerId,
          now,
          now,
        );
        this.index("companies", companyId);
        this.event("created", "companies", companyId, null, { name: coName, source: "lead_form", form_id: form.id });
      }

      // 2. Find or create Person
      if (email) {
        const existingP = this.sql.exec(`SELECT id, company_id FROM people WHERE email = ? AND deleted_at IS NULL`, email).toArray()[0];
        if (existingP) {
          personId = existingP.id as string;
          if (!companyId && existingP.company_id) companyId = existingP.company_id as string;
          if (phone) this.sql.exec(`UPDATE people SET phone = coalesce(phone, ?), updated_at = ? WHERE id = ?`, phone, now, personId);
        }
      }
      if (!personId) {
        personId = ulid();
        this.sql.exec(
          `INSERT INTO people (id, first_name, last_name, email, phone, company_id, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          personId,
          firstName,
          lastName,
          email,
          phone,
          companyId,
          ownerId,
          now,
          now,
        );
        this.index("people", personId);
        this.event("created", "people", personId, null, { first_name: firstName, email, source: "lead_form", form_id: form.id });
      }

      // 3. Optionally create Deal
      if (form.create_deal) {
        let pipelineId = form.pipeline_id as string | null;
        let stageId = form.stage_id as string | null;
        if (!pipelineId) {
          pipelineId = (this.sql.exec(`SELECT id FROM pipelines ORDER BY position LIMIT 1`).toArray()[0]?.id as string | undefined) ?? null;
        }
        if (pipelineId && !stageId) {
          stageId = (this.sql.exec(`SELECT id FROM stages WHERE pipeline_id = ? ORDER BY position LIMIT 1`, pipelineId).toArray()[0]?.id as string | undefined) ?? null;
        }
        if (pipelineId && stageId) {
          dealId = ulid();
          const dealName = `${companyName ?? `${firstName}${lastName ? ` ${lastName}` : ""}`} — ${form.name}`;
          this.sql.exec(
            `INSERT INTO deals (id, name, pipeline_id, stage_id, company_id, person_id, owner_id, stage_changed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            dealId,
            dealName.slice(0, 200),
            pipelineId,
            stageId,
            companyId,
            personId,
            ownerId,
            now,
            now,
            now,
          );
          this.index("deals", dealId);
          this.event("created", "deals", dealId, null, { name: dealName, source: "lead_form", form_id: form.id });
        }
      }

      // 4. Log form submission as timeline activity
      const lines = fields
        .map((f) => {
          const val = (values[f.key] ?? "").trim();
          return val ? `${f.label}: ${val}` : null;
        })
        .filter(Boolean);
      const links: [string, string][] = [["people", personId]];
      if (companyId) links.push(["companies", companyId]);
      if (dealId) links.push(["deals", dealId]);
      this.insertActivity(
        {
          type: "note",
          subject: `Submitted form: ${form.name}`,
          body: lines.join("\n"),
          direction: "inbound",
          actor_id: null,
          source: "lead_form",
          metadata: { form_id: form.id, form_name: form.name },
        },
        links,
      );
      this.sql.exec(`UPDATE lead_forms SET submissions = submissions + 1, updated_at = ? WHERE id = ?`, now, form.id);
    });

    this.broadcast({ type: "change", object_type: "people", id: personId, op: "create", actor_id: null });
    if (dealId) this.broadcast({ type: "change", object_type: "deals", id: dealId, op: "create", actor_id: null });
    const notifyUserId = (form.owner_id as string | null) ?? (form.created_by as string | null) ?? null;
    return {
      person_id: personId,
      company_id: companyId,
      deal_id: dealId,
      success_message: (form.success_message as string) || "Thanks! We'll be in touch shortly.",
      notify_user_id: notifyUserId,
      form_name: form.name as string,
      lead_name: [firstName, lastName].filter(Boolean).join(" "),
      lead_email: email,
    };
  }

  // ---------------------------------------------------------------- private calendar feed (.ics)

  async hasCalendarFeed(userId: string): Promise<boolean> {
    return this.sql.exec(`SELECT 1 FROM calendar_tokens WHERE user_id = ?`, userId).toArray().length > 0;
  }

  async createCalendarToken(userId: string): Promise<string> {
    const token = randomToken(24);
    const hash = await sha256(token);
    this.sql.exec(`INSERT OR REPLACE INTO calendar_tokens (user_id, token_hash, created_at) VALUES (?, ?, ?)`, userId, hash, Date.now());
    return token;
  }

  async revokeCalendarFeed(userId: string): Promise<void> {
    this.sql.exec(`DELETE FROM calendar_tokens WHERE user_id = ?`, userId);
  }

  /** Whose private calendar feed a token is, so the caller can check they're still in the workspace. */
  async calendarTokenUser(tokenHash: string): Promise<string | null> {
    return (this.sql.exec(`SELECT user_id FROM calendar_tokens WHERE token_hash = ?`, tokenHash).toArray()[0]?.user_id as string) ?? null;
  }

  async calendarFeedData(tokenHash: string, viewer?: ViewerScope): Promise<{ tasks: Values[]; deals: Values[] } | null> {
    const tok = this.sql.exec(`SELECT user_id FROM calendar_tokens WHERE token_hash = ?`, tokenHash).toArray()[0];
    if (!tok) return null;
    const uid = tok.user_id as string;
    const scoped = this.isOwnerOnly(viewer);
    const tasks = this.rows(
      `SELECT id, title, notes, due_at, related_type, related_id, updated_at FROM tasks WHERE (assignee_id = ?${scoped ? "" : " OR assignee_id IS NULL"}) AND done_at IS NULL AND due_at IS NOT NULL AND deleted_at IS NULL ORDER BY due_at ASC LIMIT 200`,
      uid,
    );
    const deals = this.rows(
      `SELECT d.id, d.name, d.close_date, d.amount_minor, d.currency, d.updated_at, s.name AS stage_name, c.name AS company_name
       FROM deals d JOIN stages s ON s.id = d.stage_id LEFT JOIN companies c ON c.id = d.company_id
       WHERE (d.owner_id = ?${scoped ? "" : " OR d.owner_id IS NULL"}) AND s.kind = 'open' AND d.close_date IS NOT NULL AND d.deleted_at IS NULL ORDER BY d.close_date ASC LIMIT 200`,
      uid,
    );
    return { tasks, deals };
  }

  // ---------------------------------------------------------------- guided sample data

  async hasSampleData(): Promise<boolean> {
    const row = this.sql.exec(`SELECT value FROM meta WHERE key = 'sample_ids'`).toArray()[0];
    return !!row?.value;
  }

  async seedSampleData(actor: Actor): Promise<{ created: number }> {
    if (await this.hasSampleData()) return { created: 0 };
    const now = Date.now();
    const dayStr = (offsetDays: number) => new Date(now + offsetDays * DAY).toISOString().slice(0, 10);
    const ids: Record<string, string[]> = { companies: [], people: [], deals: [], tasks: [], activities: [], products: [], quotes: [], email_templates: [], saved_views: [] };

    this.ctx.storage.transactionSync(() => {
      const stages = this.rows(`SELECT s.id, s.pipeline_id, s.name, s.position, s.kind FROM stages s JOIN pipelines p ON p.id = s.pipeline_id ORDER BY p.position, s.position`);
      const pipelineId = stages[0]?.pipeline_id as string | undefined;
      const openStages = stages.filter((s) => s.pipeline_id === pipelineId && s.kind === "open");
      const wonStage = stages.find((s) => s.pipeline_id === pipelineId && s.kind === "won") ?? openStages[openStages.length - 1];
      const stageAt = (idx: number) => (openStages[Math.min(idx, openStages.length - 1)]?.id ?? stages[0]?.id) as string;

      const mkCo = (name: string, domain: string, industry: string, size: string, city: string, state: string) => {
        const id = ulid();
        this.sql.exec(
          `INSERT INTO companies (id, name, domain, industry, size, city, state, owner_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id, name, domain, industry, size, city, state, actor.id, actor.id, now, now,
        );
        this.index("companies", id);
        ids.companies.push(id);
        return id;
      };
      const cNorth = mkCo("Northstar Logistics", "northstar-logistics.example", "Supply Chain", "51-200", "Minneapolis", "MN");
      const cHarbor = mkCo("Harbor Health", "harbor-health.example", "Healthcare", "201-500", "Boston", "MA");
      const cCinder = mkCo("Cinder Robotics", "cinder-robotics.example", "Manufacturing", "11-50", "Austin", "TX");
      const cLoom = mkCo("Redwood Studio", "redwood-studio.example", "Design Agency", "11-50", "Portland", "OR");

      const mkP = (first: string, last: string, email: string, title: string, companyId: string) => {
        const id = ulid();
        this.sql.exec(
          `INSERT INTO people (id, first_name, last_name, email, title, company_id, owner_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id, first, last, email, title, companyId, actor.id, actor.id, now, now,
        );
        this.index("people", id);
        ids.people.push(id);
        return id;
      };
      const pElena = mkP("Elena", "Vance", "elena@northstar-logistics.example", "VP of Operations", cNorth);
      const pMarcus = mkP("Marcus", "Chen", "marcus@northstar-logistics.example", "IT Director", cNorth);
      const pPriya = mkP("Priya", "Nair", "priya@harbor-health.example", "Chief Operating Officer", cHarbor);
      const pDevon = mkP("Devon", "Brooks", "devon@cinder-robotics.example", "Head of Procurement", cCinder);
      const pHannah = mkP("Hannah", "Lind", "hannah@redwood-studio.example", "Managing Partner", cLoom);

      if (pipelineId && openStages.length) {
        const mkD = (name: string, stageId: string, amount: number, closeDate: string, companyId: string, personId: string, closedAt: number | null = null) => {
          const id = ulid();
          this.sql.exec(
            `INSERT INTO deals (id, name, pipeline_id, stage_id, amount_minor, currency, close_date, company_id, person_id, owner_id, stage_changed_at, closed_at, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'USD', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            id, name, pipelineId, stageId, amount, closeDate, companyId, personId, actor.id, now - 4 * DAY, closedAt, actor.id, now - 8 * DAY, now,
          );
          this.index("deals", id);
          ids.deals.push(id);
          return id;
        };
        const dNorth = mkD("Northstar Annual Rollout", stageAt(2), 48_000_00, dayStr(12), cNorth, pElena);
        const dHarbor = mkD("Harbor Clinic Expansion", stageAt(1), 72_000_00, dayStr(25), cHarbor, pPriya);
        const dCinder = mkD("Cinder Pilot Program", stageAt(0), 18_500_00, dayStr(35), cCinder, pDevon);
        const dLoom = mkD("Redwood Team License", (wonStage?.id as string) ?? stageAt(2), 14_400_00, dayStr(-3), cLoom, pHannah, now - 3 * DAY);

        // Multi-contact buying committee on Northstar deal
        this.sql.exec(`INSERT OR IGNORE INTO deal_people (deal_id, person_id, role, created_at) VALUES (?, ?, 'Champion', ?), (?, ?, 'Technical', ?)`, dNorth, pElena, now, dNorth, pMarcus, now);

        // Sample tasks (one overdue, one today, two upcoming)
        const mkT = (title: string, dueOffsetDays: number, relType: string, relId: string) => {
          const id = ulid();
          this.sql.exec(
            `INSERT INTO tasks (id, title, due_at, assignee_id, related_type, related_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            id, title, now + dueOffsetDays * DAY, actor.id, relType, relId, actor.id, now, now,
          );
          this.index("tasks", id);
          ids.tasks.push(id);
        };
        mkT("Send revised security checklist to Marcus", -1, "deals", dNorth);
        mkT("Follow up with Elena on rollout quote", 0, "deals", dNorth);
        mkT("Prep discovery agenda for Harbor Health", 2, "deals", dHarbor);
        mkT("Schedule onboarding kickoff with Hannah", 4, "deals", dLoom);

        // Sample activities
        const a1 = this.insertActivity(
          { type: "call", subject: "Discovery call with Elena & Marcus", body: "Team needs 45 seats across 3 regional hubs. Main priorities: fast search, automated email capture, and clean quotes.", actor_id: actor.id, occurred_at: now - 3 * DAY },
          [["deals", dNorth], ["companies", cNorth], ["people", pElena], ["people", pMarcus]],
        );
        const a2 = this.insertActivity(
          { type: "note", subject: "Harbor Health requirements", body: "Priya wants a live demo focused on custom objects and reporting next Tuesday.", actor_id: actor.id, occurred_at: now - 2 * DAY },
          [["deals", dHarbor], ["companies", cHarbor], ["people", pPriya]],
        );
        const a3 = this.insertActivity(
          { type: "meeting", subject: "Kickoff intro with Devon", body: "Evaluating a 90-day pilot before scaling to full operations team.", actor_id: actor.id, occurred_at: now - 1 * DAY },
          [["deals", dCinder], ["companies", cCinder], ["people", pDevon]],
        );
        ids.activities.push(a1, a2, a3);

        // Sample products & quote
        const prod1 = ulid();
        const prod2 = ulid();
        this.sql.exec(
          `INSERT INTO products (id, name, sku, description, unit_price_minor, currency, active, created_at, updated_at) VALUES (?, 'Annual Team Plan', 'PLAN-YR', 'Unlimited records, automations, and API access', 3600000, 'USD', 1, ?, ?), (?, 'Guided Onboarding & Migration', 'ONB-01', 'Data import, pipeline setup, and team training', 1200000, 'USD', 1, ?, ?)`,
          prod1, now, now, prod2, now, now,
        );
        ids.products.push(prod1, prod2);

        const qId = ulid();
        const used = Number(this.sql.exec(`SELECT coalesce(max(number), 0) AS m FROM quotes`).one().m);
        const qNum = Math.max(used, 1000) + 1;
        this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('quote_seq', ?)`, String(qNum));
        this.sql.exec(
          `INSERT INTO quotes (id, number, deal_id, title, currency, valid_until, discount_bp, tax_bp, tax_label, notes, terms, created_by, created_at, updated_at)
           VALUES (?, ?, ?, 'Northstar Annual Rollout', 'USD', ?, 0, 0, 'Tax', 'Includes priority migration support.', 'Net 30 upon acceptance.', ?, ?, ?)`,
          qId, qNum, dNorth, dayStr(30), actor.id, now, now,
        );
        this.writeQuoteLines(qId, "USD", [
          { product_id: prod1, name: "Annual Team Plan", description: "45 seats across 3 hubs", quantity_milli: 1000, unit_price_minor: 3600000, discount_bp: 0 },
          { product_id: prod2, name: "Guided Onboarding & Migration", description: "White-glove data import & training", quantity_milli: 1000, unit_price_minor: 1200000, discount_bp: 0 },
        ]);
        this.refreshQuote(qId);
        ids.quotes.push(qId);
      }

      // Sample email templates
      const t1 = ulid();
      const t2 = ulid();
      this.sql.exec(
        `INSERT INTO email_templates (id, name, subject, body, created_by, created_at, updated_at) VALUES
         (?, 'Quick follow-up', 'Checking in, {{first_name}}', 'Hi {{first_name}},\n\nWanted to quickly follow up on our last conversation and see if you had any questions on next steps for {{company}}.\n\nHappy to jump on a 10-minute call this week if helpful.\n\nBest,\n{{sender_name}}', ?, ?, ?),
         (?, 'Post-demo recap', 'Recap & next steps for {{company}}', 'Hi {{first_name}},\n\nThanks for making time today! Here is a quick summary of what we covered and the next steps we discussed.\n\nLet me know if you want me to loop in anyone else on your team.\n\nBest,\n{{sender_name}}', ?, ?, ?)`,
        t1, actor.id, now, now, t2, actor.id, now, now,
      );
      ids.email_templates.push(t1, t2);

      // Sample saved view
      const v1 = ulid();
      this.sql.exec(
        `INSERT INTO saved_views (id, object_type, object_id, name, config, shared, created_by, created_at, updated_at) VALUES (?, 'people', NULL, 'VPs & Executives', ?, 1, ?, ?, ?)`,
        v1,
        JSON.stringify({ sort: "updated_desc", filters: [{ field: "title", op: "contains", value: "VP" }] }),
        actor.id,
        now,
        now,
      );
      ids.saved_views.push(v1);

      this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('sample_ids', ?)`, JSON.stringify(ids));
    });

    this.dashboardCache.clear();
    this.broadcast({ type: "change", object_type: "deals", id: ids.deals[0] ?? "", op: "create", actor_id: actor.id });
    return { created: Object.values(ids).reduce((a, b) => a + b.length, 0) };
  }

  async clearSampleData(actor: Actor): Promise<{ removed: number }> {
    const row = this.sql.exec(`SELECT value FROM meta WHERE key = 'sample_ids'`).toArray()[0];
    if (!row?.value) return { removed: 0 };
    const ids = JSON.parse(row.value as string) as Record<string, string[]>;
    let removed = 0;
    this.ctx.storage.transactionSync(() => {
      for (const id of ids.quotes ?? []) {
        this.sql.exec(`DELETE FROM quote_lines WHERE quote_id = ?`, id);
        removed += this.sql.exec(`DELETE FROM quotes WHERE id = ?`, id).rowsWritten;
      }
      for (const id of ids.products ?? []) removed += this.sql.exec(`DELETE FROM products WHERE id = ?`, id).rowsWritten;
      for (const id of ids.activities ?? []) {
        this.sql.exec(`DELETE FROM activity_links WHERE activity_id = ?`, id);
        this.unindex("activities", id);
        removed += this.sql.exec(`DELETE FROM activities WHERE id = ?`, id).rowsWritten;
      }
      for (const id of ids.tasks ?? []) {
        this.unindex("tasks", id);
        removed += this.sql.exec(`DELETE FROM tasks WHERE id = ?`, id).rowsWritten;
      }
      for (const id of ids.deals ?? []) {
        this.sql.exec(`DELETE FROM deal_people WHERE deal_id = ?`, id);
        this.sql.exec(`DELETE FROM activity_links WHERE object_type = 'deals' AND object_id = ?`, id);
        this.unindex("deals", id);
        removed += this.sql.exec(`DELETE FROM deals WHERE id = ?`, id).rowsWritten;
      }
      for (const id of ids.people ?? []) {
        this.sql.exec(`DELETE FROM deal_people WHERE person_id = ?`, id);
        this.sql.exec(`DELETE FROM activity_links WHERE object_type = 'people' AND object_id = ?`, id);
        this.unindex("people", id);
        removed += this.sql.exec(`DELETE FROM people WHERE id = ?`, id).rowsWritten;
      }
      for (const id of ids.companies ?? []) {
        this.sql.exec(`DELETE FROM activity_links WHERE object_type = 'companies' AND object_id = ?`, id);
        this.unindex("companies", id);
        removed += this.sql.exec(`DELETE FROM companies WHERE id = ?`, id).rowsWritten;
      }
      for (const id of ids.email_templates ?? []) removed += this.sql.exec(`DELETE FROM email_templates WHERE id = ?`, id).rowsWritten;
      for (const id of ids.saved_views ?? []) removed += this.sql.exec(`DELETE FROM saved_views WHERE id = ?`, id).rowsWritten;
      this.sql.exec(`DELETE FROM meta WHERE key = 'sample_ids'`);
    });
    this.dashboardCache.clear();
    this.broadcast({ type: "change", object_type: "deals", id: "", op: "delete", actor_id: actor.id });
    return { removed };
  }

  // ---------------------------------------------------------------- follow-up sequences

  async listSequences(): Promise<Values[]> {
    return this.rows(
      `SELECT s.*, (SELECT count(*) FROM sequence_enrollments e WHERE e.sequence_id = s.id AND e.status = 'active') AS active_count
       FROM sequences s ORDER BY s.created_at DESC`,
    ).map((r) => ({
      ...r,
      steps: typeof r.steps === "string" ? JSON.parse(r.steps) : r.steps,
      enabled: Boolean(r.enabled),
      auto_send: Boolean(r.auto_send),
      weekdays_only: Boolean(r.weekdays_only),
    }));
  }

  async createSequence(input: z.infer<typeof sequenceInput>, actor: Actor): Promise<Values> {
    const id = ulid();
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO sequences (id, name, steps, enabled, auto_send, weekdays_only, send_start_hour, send_end_hour, timezone, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name,
      JSON.stringify(input.steps),
      input.enabled ? 1 : 0,
      input.auto_send ? 1 : 0,
      input.weekdays_only ? 1 : 0,
      input.send_start_hour ?? 9,
      input.send_end_hour ?? 17,
      input.timezone ?? "UTC",
      actor.id,
      now,
      now,
    );
    this.event("created", "sequences", id, actor.id, { name: input.name });
    return {
      id,
      name: input.name,
      steps: input.steps,
      enabled: input.enabled,
      auto_send: Boolean(input.auto_send),
      weekdays_only: Boolean(input.weekdays_only),
      send_start_hour: input.send_start_hour ?? 9,
      send_end_hour: input.send_end_hour ?? 17,
      timezone: input.timezone ?? "UTC",
      active_count: 0,
      created_by: actor.id,
      created_at: now,
      updated_at: now,
    };
  }

  async updateSequence(id: string, patch: z.infer<typeof sequencePatch>): Promise<Values> {
    const cur = this.sql.exec(`SELECT * FROM sequences WHERE id = ?`, id).toArray()[0];
    if (!cur) throw new AppError("not_found", "Sequence not found");
    const name = patch.name ?? (cur.name as string);
    const steps = patch.steps ? JSON.stringify(patch.steps) : (cur.steps as string);
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (cur.enabled as number);
    const auto_send = patch.auto_send !== undefined ? (patch.auto_send ? 1 : 0) : (cur.auto_send as number);
    const weekdays_only = patch.weekdays_only !== undefined ? (patch.weekdays_only ? 1 : 0) : (cur.weekdays_only as number);
    const send_start_hour = patch.send_start_hour ?? (cur.send_start_hour as number);
    const send_end_hour = patch.send_end_hour ?? (cur.send_end_hour as number);
    const timezone = patch.timezone ?? (cur.timezone as string);
    const now = Date.now();
    this.sql.exec(
      `UPDATE sequences SET name = ?, steps = ?, enabled = ?, auto_send = ?, weekdays_only = ?, send_start_hour = ?, send_end_hour = ?, timezone = ?, updated_at = ? WHERE id = ?`,
      name,
      steps,
      enabled,
      auto_send,
      weekdays_only,
      send_start_hour,
      send_end_hour,
      timezone,
      now,
      id,
    );
    return {
      id,
      name,
      steps: JSON.parse(steps),
      enabled: Boolean(enabled),
      auto_send: Boolean(auto_send),
      weekdays_only: Boolean(weekdays_only),
      send_start_hour,
      send_end_hour,
      timezone,
      updated_at: now,
    };
  }

  async deleteSequence(id: string): Promise<void> {
    const res = this.sql.exec(`DELETE FROM sequences WHERE id = ?`, id);
    if (res.rowsWritten === 0) throw new AppError("not_found", "Sequence not found");
  }

  async listDueAutoEnrollments(now = Date.now(), limit = 50): Promise<Values[]> {
    return this.rows(
      `SELECT e.id AS enrollment_id, e.created_by, s.weekdays_only, s.send_start_hour, s.send_end_hour, s.timezone, p.email
       FROM sequence_enrollments e
       JOIN sequences s ON s.id = e.sequence_id
       JOIN people p ON p.id = e.person_id
       WHERE e.status = 'active'
         AND s.enabled = 1
         AND s.auto_send = 1
         AND p.deleted_at IS NULL
         AND p.email IS NOT NULL
         AND e.next_run_at IS NOT NULL
         AND e.next_run_at <= ?
       ORDER BY e.next_run_at ASC
       LIMIT ?`,
      now,
      Math.min(Math.max(limit, 1), 200),
    ).filter((r) => !this.isSuppressedSync(r.email as string)).map((r) => ({
      enrollment_id: r.enrollment_id,
      created_by: r.created_by,
      weekdays_only: Boolean(r.weekdays_only),
      send_start_hour: Number(r.send_start_hour ?? 9),
      send_end_hour: Number(r.send_end_hour ?? 17),
      timezone: String(r.timezone ?? "UTC"),
    }));
  }

  async enrollInSequence(sequenceId: string, personId: string, actor: Actor): Promise<Values> {
    const seq = this.sql.exec(`SELECT * FROM sequences WHERE id = ?`, sequenceId).toArray()[0];
    if (!seq) throw new AppError("not_found", "Sequence not found");
    if (!seq.enabled) throw new AppError("validation", "This sequence is paused");
    const person = this.sql.exec(`SELECT id, email FROM people WHERE id = ? AND deleted_at IS NULL`, personId).toArray()[0];
    if (!person) throw new AppError("not_found", "Person not found");
    if (!person.email) throw new AppError("validation", "Add an email address to this person before enrolling in a sequence");
    if (this.isSuppressedSync(person.email as string)) throw new AppError("validation", "This person unsubscribed from sequence emails");
    const dup = this.sql.exec(`SELECT id FROM sequence_enrollments WHERE sequence_id = ? AND person_id = ? AND status = 'active'`, sequenceId, personId).toArray()[0];
    if (dup) throw new AppError("conflict", "This person is already active in that sequence");
    const steps = JSON.parse(seq.steps as string) as { delay_days: number }[];
    const now = Date.now();
    const id = ulid();
    const nextRun = steps.length ? now + (steps[0].delay_days ?? 0) * DAY : null;
    this.sql.exec(
      `INSERT INTO sequence_enrollments (id, sequence_id, person_id, current_step, next_run_at, status, created_by, created_at, updated_at) VALUES (?, ?, ?, 0, ?, 'active', ?, ?, ?)`,
      id,
      sequenceId,
      personId,
      nextRun,
      actor.id,
      now,
      now,
    );
    this.event("sequence_enrolled", "people", personId, actor.id, { sequence_id: sequenceId, sequence_name: seq.name });
    return { id, sequence_id: sequenceId, sequence_name: seq.name, person_id: personId, current_step: 0, total_steps: steps.length, next_run_at: nextRun, status: "active", created_at: now };
  }

  async listPersonEnrollments(personId: string): Promise<Values[]> {
    return this.rows(
      `SELECT e.*, s.name AS sequence_name, s.steps AS sequence_steps
       FROM sequence_enrollments e JOIN sequences s ON s.id = e.sequence_id
       WHERE e.person_id = ? ORDER BY e.created_at DESC`,
      personId,
    ).map((r) => {
      const steps = typeof r.sequence_steps === "string" ? JSON.parse(r.sequence_steps) : [];
      return {
        id: r.id,
        sequence_id: r.sequence_id,
        sequence_name: r.sequence_name,
        person_id: r.person_id,
        current_step: r.current_step,
        total_steps: Array.isArray(steps) ? steps.length : 0,
        next_step: Array.isArray(steps) ? (steps[Number(r.current_step)] ?? null) : null,
        next_run_at: r.next_run_at,
        status: r.status,
        created_at: r.created_at,
        updated_at: r.updated_at,
      };
    });
  }

  async updateEnrollmentStatus(enrollmentId: string, status: "active" | "paused", viewer?: ViewerScope): Promise<Values> {
    const row = this.sql.exec(`SELECT * FROM sequence_enrollments WHERE id = ?`, enrollmentId).toArray()[0];
    if (!row) throw new AppError("not_found", "Enrollment not found");
    this.assertEnrollmentVisible(row, viewer);
    if (row.status === "completed") throw new AppError("conflict", "Completed enrollments cannot be resumed");
    const now = Date.now();
    this.sql.exec(`UPDATE sequence_enrollments SET status = ?, updated_at = ? WHERE id = ?`, status, now, enrollmentId);
    return { id: enrollmentId, status, updated_at: now };
  }

  async prepareNextSequenceStep(enrollmentId: string): Promise<{
    enrollment_id: string;
    sequence_name: string;
    step_index: number;
    total_steps: number;
    step: { delay_days: number; subject: string; body: string };
    person: { id: string; first_name: string; last_name: string | null; email: string; company_name: string | null };
  }> {
    return this.readNextSequenceStep(enrollmentId);
  }

  private readNextSequenceStep(enrollmentId: string) {
    const row = this.sql
      .exec(
        `SELECT e.*, s.name AS sequence_name, s.steps AS sequence_steps, p.first_name, p.last_name, p.email, c.name AS company_name
         FROM sequence_enrollments e
         JOIN sequences s ON s.id = e.sequence_id
         JOIN people p ON p.id = e.person_id
         LEFT JOIN companies c ON c.id = p.company_id
         WHERE e.id = ? AND p.deleted_at IS NULL`,
        enrollmentId,
      )
      .toArray()[0];
    if (!row) throw new AppError("not_found", "Enrollment not found");
    if (row.status !== "active") throw new AppError("conflict", `Enrollment is ${row.status}`);
    if (!row.email) throw new AppError("validation", "Person has no email address");
    const steps = JSON.parse(row.sequence_steps as string) as { delay_days: number; subject: string; body: string }[];
    const idx = Number(row.current_step);
    if (idx >= steps.length) throw new AppError("conflict", "All steps have already been sent");
    return {
      enrollment_id: enrollmentId,
      sequence_name: row.sequence_name as string,
      step_index: idx,
      total_steps: steps.length,
      step: steps[idx],
      person: {
        id: row.person_id as string,
        first_name: row.first_name as string,
        last_name: (row.last_name as string | null) ?? null,
        email: row.email as string,
        company_name: (row.company_name as string | null) ?? null,
      },
    };
  }

  /**
   * Claim the next step of an enrollment for sending: read it and move the
   * enrollment past it in one step. Two senders (the hourly run and a "send
   * next" click, or two overlapping runs) can't both get the same step, and a
   * failure after the email went out can't make it go out again. If the send
   * itself fails, releaseSequenceStep() puts the step back.
   */
  /** Owner-only mode: an enrollment is visible to whoever can see its person. */
  private assertEnrollmentVisible(row: Row, viewer?: ViewerScope): void {
    if (!this.isOwnerOnly(viewer)) return;
    const person = this.sql.exec(`SELECT owner_id FROM people WHERE id = ?`, row.person_id).toArray()[0];
    if (person?.owner_id !== viewer!.userId) throw new AppError("not_found", "Enrollment not found");
  }

  async claimNextSequenceStep(enrollmentId: string, viewer?: ViewerScope): Promise<
    Awaited<ReturnType<WorkspaceDO["prepareNextSequenceStep"]>> & { advanced: { current_step: number; status: string; next_run_at: number | null }; unsubscribe_token: string }
  > {
    let out!: Awaited<ReturnType<WorkspaceDO["claimNextSequenceStep"]>>;
    let error: unknown = null;
    this.ctx.storage.transactionSync(() => {
      // prepareNextSequenceStep is synchronous apart from its async signature; run its checks inline.
      try {
        if (viewer) {
          const row = this.sql.exec(`SELECT * FROM sequence_enrollments WHERE id = ?`, enrollmentId).toArray()[0];
          if (!row) throw new AppError("not_found", "Enrollment not found");
          this.assertEnrollmentVisible(row, viewer);
        }
        const prep = this.readNextSequenceStep(enrollmentId);
        if (this.isSuppressedSync(prep.person.email)) {
          this.sql.exec(`UPDATE sequence_enrollments SET status = 'paused', next_run_at = NULL, updated_at = ? WHERE id = ?`, Date.now(), enrollmentId);
          throw new AppError("conflict", "This person unsubscribed from sequence emails");
        }
        const advanced = this.advanceEnrollmentStepSync(enrollmentId, prep.step_index);
        out = { ...prep, advanced, unsubscribe_token: this.unsubscribeTokenSync(prep.person.id, prep.person.email) };
      } catch (err) {
        error = err;
      }
    });
    if (error) throw error;
    return out;
  }

  // ---------------------------------------------------------------- unsubscribe (sequence emails)

  private isSuppressedSync(email: string): boolean {
    return this.sql.exec(`SELECT 1 FROM email_suppressions WHERE email_hash = ?`, emailKey(email)).toArray().length > 0;
  }

  /** The person's unsubscribe token for their current address (made on first use). */
  private unsubscribeTokenSync(personId: string, email: string): string {
    const key = emailKey(email);
    const row = this.sql.exec(`SELECT token FROM unsubscribe_tokens WHERE person_id = ? AND email_hash = ?`, personId, key).toArray()[0];
    if (row) return row.token as string;
    const token = randomToken(16);
    this.sql.exec(`INSERT INTO unsubscribe_tokens (token, person_id, email_hash, created_at) VALUES (?, ?, ?, ?)`, token, personId, key, Date.now());
    return token;
  }

  /**
   * One-click unsubscribe from a sequence email: the address goes on this
   * workspace's suppression list and every enrollment for it stops.
   */
  async unsubscribeByToken(token: string): Promise<boolean> {
    const row = this.sql.exec(`SELECT person_id, email_hash FROM unsubscribe_tokens WHERE token = ?`, token).toArray()[0];
    if (!row) return false;
    this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      this.sql.exec(`INSERT OR IGNORE INTO email_suppressions (email_hash, reason, created_at) VALUES (?, 'unsubscribed', ?)`, row.email_hash, now);
      this.sql.exec(
        `UPDATE sequence_enrollments SET status = 'paused', next_run_at = NULL, updated_at = ? WHERE person_id = ? AND status = 'active'`,
        now,
        row.person_id,
      );
      if (this.sql.exec(`SELECT 1 FROM people WHERE id = ? AND deleted_at IS NULL`, row.person_id).toArray().length) {
        this.insertActivity({ type: "system", subject: "Unsubscribed from sequence emails", actor_id: null, metadata: {} }, [["people", row.person_id as string]]);
      }
    });
    return true;
  }

  /**
   * Remember that an address can't be emailed (it bounced or reported spam: Email Service refused
   * it), and pause every sequence enrollment for it.
   */
  async suppressEmail(email: string, reason: "bounced" | "unsubscribed"): Promise<void> {
    const key = emailKey(email);
    this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      this.sql.exec(`INSERT INTO email_suppressions (email_hash, reason, created_at) VALUES (?, ?, ?) ON CONFLICT(email_hash) DO UPDATE SET reason = excluded.reason`, key, reason, now);
      for (const p of this.sql.exec(`SELECT id, email FROM people WHERE email = ? AND deleted_at IS NULL`, email.trim().toLowerCase()).toArray()) {
        this.sql.exec(`UPDATE sequence_enrollments SET status = 'paused', next_run_at = NULL, updated_at = ? WHERE person_id = ? AND status = 'active'`, now, p.id);
        this.insertActivity({ type: "system", subject: reason === "bounced" ? `Emails to ${p.email} are bouncing (or were reported as spam): sequences paused` : "Unsubscribed from sequence emails", actor_id: null, metadata: {} }, [["people", p.id as string]]);
      }
    });
  }

  /** Why emails to this address are blocked ("unsubscribed" or "bounced"), or null. */
  private suppressionReasonSync(email: string): string | null {
    return (this.sql.exec(`SELECT reason FROM email_suppressions WHERE email_hash = ?`, emailKey(email)).toArray()[0]?.reason as string) ?? null;
  }

  /** Whether sequence emails to this person are blocked because they unsubscribed. */
  async isUnsubscribed(personId: string): Promise<boolean> {
    const p = this.sql.exec(`SELECT email FROM people WHERE id = ?`, personId).toArray()[0];
    return Boolean(p?.email && this.isSuppressedSync(p.email as string));
  }

  /** Enrollments due now but outside their send window wait an hour, so they don't hold up others. */
  async deferEnrollments(ids: string[], until: number): Promise<void> {
    for (const id of ids) this.sql.exec(`UPDATE sequence_enrollments SET next_run_at = ? WHERE id = ? AND status = 'active'`, until, id);
  }

  /** Undo a claim whose email couldn't be sent, so the step is tried again later. */
  async releaseSequenceStep(enrollmentId: string, stepIndex: number, retryAt = Date.now() + 60 * 60 * 1000): Promise<void> {
    this.sql.exec(
      `UPDATE sequence_enrollments SET current_step = ?, status = 'active', next_run_at = ?, updated_at = ? WHERE id = ? AND current_step = ?`,
      stepIndex,
      retryAt,
      Date.now(),
      enrollmentId,
      stepIndex + 1,
    );
  }

  async advanceEnrollmentStep(enrollmentId: string): Promise<{ current_step: number; status: string; next_run_at: number | null }> {
    return this.advanceEnrollmentStepSync(enrollmentId);
  }

  /** Move past the current step; with `expectedStep`, only if the enrollment is still on it. */
  private advanceEnrollmentStepSync(enrollmentId: string, expectedStep?: number): { current_step: number; status: string; next_run_at: number | null } {
    const row = this.sql
      .exec(`SELECT e.*, s.steps AS sequence_steps FROM sequence_enrollments e JOIN sequences s ON s.id = e.sequence_id WHERE e.id = ?`, enrollmentId)
      .toArray()[0];
    if (!row) throw new AppError("not_found", "Enrollment not found");
    if (expectedStep !== undefined && Number(row.current_step) !== expectedStep) throw new AppError("conflict", "This step was just sent");
    const steps = JSON.parse(row.sequence_steps as string) as { delay_days: number }[];
    const nextIdx = Number(row.current_step) + 1;
    const now = Date.now();
    const completed = nextIdx >= steps.length;
    const status = completed ? "completed" : "active";
    const nextRun = completed ? null : now + (steps[nextIdx]?.delay_days ?? 1) * DAY;
    this.sql.exec(
      `UPDATE sequence_enrollments SET current_step = ?, status = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
      nextIdx,
      status,
      nextRun,
      now,
      enrollmentId,
    );
    return { current_step: nextIdx, status, next_run_at: nextRun };
  }

  // ---------------------------------------------------------------- pipeline & stage editor

  async updatePipeline(id: string, input: z.infer<typeof pipelineUpdateInput>, actor: Actor): Promise<Values> {
    this.ctx.storage.transactionSync(() => {
      const existing = this.sql.exec(`SELECT * FROM pipelines WHERE id = ?`, id).toArray()[0];
      if (!existing) throw new AppError("not_found", "Pipeline not found");
      if (input.name) {
        this.sql.exec(`UPDATE pipelines SET name = ? WHERE id = ?`, input.name, id);
      }

      const stages = input.stages;
      if (stages) {
        const curStages = this.sql.exec(`SELECT * FROM stages WHERE pipeline_id = ?`, id).toArray();
        const curIds = new Set(curStages.map((s) => s.id as string));
        const keepIds = new Set(stages.map((s) => s.id).filter((x): x is string => Boolean(x) && curIds.has(x!)));

        for (const s of curStages) {
          const sid = s.id as string;
          if (!keepIds.has(sid)) {
            const cnt = Number(this.sql.exec(`SELECT count(*) AS n FROM deals WHERE stage_id = ? AND deleted_at IS NULL`, sid).one().n);
            if (cnt > 0) {
              throw new AppError("conflict", `Cannot delete stage "${s.name}" while ${cnt} deal${cnt === 1 ? "" : "s"} are in it. Move them first.`);
            }
            const totalRefs = Number(this.sql.exec(`SELECT count(*) AS n FROM deals WHERE stage_id = ?`, sid).one().n);
            if (totalRefs === 0) {
              this.sql.exec(`DELETE FROM stages WHERE id = ?`, sid);
            }
          }
        }

        stages.forEach((st, idx) => {
          const rotting = st.kind === "open" ? (st.rotting_days ?? 14) : 0;
          if (st.id && curIds.has(st.id)) {
            this.sql.exec(
              `UPDATE stages SET name = ?, position = ?, probability = ?, kind = ?, rotting_days = ? WHERE id = ?`,
              st.name,
              idx,
              st.probability,
              st.kind,
              rotting,
              st.id,
            );
          } else {
            this.sql.exec(
              `INSERT INTO stages (id, pipeline_id, name, position, probability, kind, rotting_days) VALUES (?, ?, ?, ?, ?, ?, ?)`,
              ulid(),
              id,
              st.name,
              idx,
              st.probability,
              st.kind,
              rotting,
            );
          }
        });
      }

      this.event("updated", "pipelines", id, actor.id, { name: input.name ?? existing.name, stages: stages?.length ?? null });
    });
    this.broadcast({ type: "change", object_type: "pipelines", id, op: "update", actor_id: actor.id });
    const all = await this.pipelines();
    return all.find((p) => p.id === id) ?? all[0];
  }

  // ---------------------------------------------------------------- revenue goals

  async listGoals(viewer?: ViewerScope): Promise<Values[]> {
    if (this.isOwnerOnly(viewer)) {
      return this.rows(`SELECT * FROM revenue_goals WHERE owner_id = ? ORDER BY period DESC`, viewer!.userId);
    }
    return this.rows(`SELECT * FROM revenue_goals ORDER BY period DESC, owner_id IS NOT NULL ASC`);
  }

  async upsertGoal(input: z.infer<typeof revenueGoalInput>, actor: Actor): Promise<Values> {
    const ownerId = input.owner_id ?? null;
    const now = Date.now();
    const existing = ownerId
      ? this.sql.exec(`SELECT id FROM revenue_goals WHERE period = ? AND owner_id = ? AND currency = ?`, input.period, ownerId, input.currency).toArray()[0]
      : this.sql.exec(`SELECT id FROM revenue_goals WHERE period = ? AND owner_id IS NULL AND currency = ?`, input.period, input.currency).toArray()[0];
    let id: string;
    if (existing) {
      id = existing.id as string;
      this.sql.exec(`UPDATE revenue_goals SET target_minor = ?, updated_at = ? WHERE id = ?`, input.target_minor, now, id);
    } else {
      id = ulid();
      this.sql.exec(
        `INSERT INTO revenue_goals (id, period, owner_id, currency, target_minor, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.period,
        ownerId,
        input.currency,
        input.target_minor,
        actor.id,
        now,
        now,
      );
    }
    this.event("updated", "revenue_goals", id, actor.id, { period: input.period, target_minor: input.target_minor });
    this.dashboardCache.clear();
    return this.sql.exec(`SELECT * FROM revenue_goals WHERE id = ?`, id).one();
  }

  async deleteGoal(id: string): Promise<void> {
    const res = this.sql.exec(`DELETE FROM revenue_goals WHERE id = ?`, id);
    if (res.rowsWritten === 0) throw new AppError("not_found", "Goal not found");
    this.dashboardCache.clear();
  }

  private computeGoalsProgress(currency: string, ownerId: string | null, now: number, ownerOnly = false): Values[] {
    const d = new Date(now);
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth(); // 0-11
    const monthPeriod = `${y}-${String(m + 1).padStart(2, "0")}`;
    const q = Math.floor(m / 3) + 1;
    const quarterPeriod = `${y}-Q${q}`;

    const rows =
      ownerId && ownerOnly
        ? this.rows(
            `SELECT * FROM revenue_goals WHERE currency = ? AND period IN (?, ?) AND owner_id = ? ORDER BY period ASC`,
            currency,
            monthPeriod,
            quarterPeriod,
            ownerId,
          )
        : ownerId
          ? this.rows(
              `SELECT * FROM revenue_goals WHERE currency = ? AND period IN (?, ?) AND (owner_id = ? OR owner_id IS NULL) ORDER BY period ASC, owner_id IS NOT NULL DESC`,
              currency,
              monthPeriod,
              quarterPeriod,
              ownerId,
            )
          : this.rows(
              `SELECT * FROM revenue_goals WHERE currency = ? AND period IN (?, ?) ORDER BY period ASC, owner_id IS NOT NULL ASC`,
              currency,
              monthPeriod,
              quarterPeriod,
            );

    return rows.map((g) => {
      const period = String(g.period);
      let startMs: number;
      let endMs: number;
      let startIso: string;
      let endIso: string;
      if (period.includes("-Q")) {
        const [py, pq] = period.split("-Q").map(Number);
        const startMonth = (pq - 1) * 3;
        startMs = Date.UTC(py, startMonth, 1);
        endMs = Date.UTC(py, startMonth + 3, 1);
        startIso = new Date(startMs).toISOString().slice(0, 10);
        endIso = new Date(endMs - 1).toISOString().slice(0, 10);
      } else {
        const [py, pm] = period.split("-").map(Number);
        startMs = Date.UTC(py, pm - 1, 1);
        endMs = Date.UTC(py, pm, 1);
        startIso = new Date(startMs).toISOString().slice(0, 10);
        endIso = new Date(endMs - 1).toISOString().slice(0, 10);
      }
      const gOwner = (g.owner_id as string | null) ?? null;
      const oSql = gOwner ? "AND d.owner_id = ?" : "";
      const oArg = gOwner ? [gOwner] : [];
      const wonMinor = Number(
        this.sql
          .exec(
            `SELECT coalesce(sum(d.amount_minor), 0) AS total FROM deals d JOIN stages s ON s.id = d.stage_id
             WHERE d.deleted_at IS NULL AND s.kind = 'won' AND d.currency = ? AND coalesce(d.closed_at, d.stage_changed_at, d.updated_at) >= ? AND coalesce(d.closed_at, d.stage_changed_at, d.updated_at) < ? ${oSql}`,
            currency,
            startMs,
            endMs,
            ...oArg,
          )
          .one().total ?? 0,
      );
      const weightedOpen = Number(
        this.sql
          .exec(
            `SELECT coalesce(sum(d.amount_minor * s.probability / 100.0), 0) AS total FROM deals d JOIN stages s ON s.id = d.stage_id
             WHERE d.deleted_at IS NULL AND s.kind = 'open' AND d.currency = ? AND d.close_date BETWEEN ? AND ? ${oSql}`,
            currency,
            startIso,
            endIso,
            ...oArg,
          )
          .one().total ?? 0,
      );
      return {
        ...g,
        won_minor: wonMinor,
        weighted_open_minor: Math.round(weightedOpen),
      };
    });
  }

  // ---------------------------------------------------------------- global tags

  /** Adds the per-record counts (COUNTS) to rows that have already been chosen and limited. */
  private withCounts(type: ObjectType, rows: Values[]): Values[] {
    const cols = COUNTS[type];
    if (!cols || !rows.length) return rows;
    const byId = new Map(rows.map((r) => [r.id as string, r]));
    const ids = [...byId.keys()];
    for (let i = 0; i < ids.length; i += MAX_IN) {
      const chunk = ids.slice(i, i + MAX_IN);
      for (const c of this.sql.exec(`SELECT t.id, ${cols} FROM ${type} t WHERE t.id IN (${chunk.map(() => "?").join(",")})`, ...chunk)) {
        Object.assign(byId.get(c.id as string)!, c);
      }
    }
    return rows;
  }

  private tagsForRecords(type: "people" | "companies" | "deals", ids: string[]): Map<string, Values[]> {
    const out = new Map<string, Values[]>();
    // A statement takes at most 100 bound values, and a list page can hold 200 records.
    const rows: Values[] = [];
    for (let i = 0; i < ids.length; i += MAX_IN) {
      const chunk = ids.slice(i, i + MAX_IN);
      rows.push(
        ...this.rows(
          `SELECT rt.object_id, tg.id, tg.name, tg.color
           FROM record_tags rt JOIN tags tg ON tg.id = rt.tag_id
           WHERE rt.object_type = ? AND rt.object_id IN (${chunk.map(() => "?").join(",")})
           ORDER BY lower(tg.name) ASC`,
          type,
          ...chunk,
        ),
      );
    }
    for (const r of rows) {
      const oid = r.object_id as string;
      const arr = out.get(oid) ?? [];
      arr.push({ id: r.id, name: r.name, color: r.color });
      out.set(oid, arr);
    }
    return out;
  }

  async listTags(): Promise<Values[]> {
    return this.rows(
      `SELECT t.*, (SELECT count(*) FROM record_tags rt WHERE rt.tag_id = t.id) AS usage_count
       FROM tags t ORDER BY lower(t.name) ASC`,
    );
  }

  async createTag(input: z.infer<typeof tagInput>): Promise<Values> {
    const existing = this.sql.exec(`SELECT * FROM tags WHERE lower(name) = lower(?)`, input.name).toArray()[0];
    if (existing) throw new AppError("conflict", `Tag "${input.name}" already exists`);
    const id = ulid();
    const now = Date.now();
    this.sql.exec(`INSERT INTO tags (id, name, color, created_at) VALUES (?, ?, ?, ?)`, id, input.name, input.color, now);
    this.broadcast({ type: "change", object_type: "tags", id, op: "create", actor_id: null });
    return { id, name: input.name, color: input.color, usage_count: 0, created_at: now };
  }

  async deleteTag(id: string): Promise<void> {
    const res = this.sql.exec(`DELETE FROM tags WHERE id = ?`, id);
    if (res.rowsWritten === 0) throw new AppError("not_found", "Tag not found");
    this.broadcast({ type: "change", object_type: "tags", id, op: "delete", actor_id: null });
  }

  async setRecordTags(type: "people" | "companies" | "deals", recordId: string, tagIds: string[], actor: Actor, viewer?: ViewerScope): Promise<Values[]> {
    assertRecordVisibleTo(this.sql, type, recordId, viewer);
    const uniqueIds = [...new Set(tagIds)];
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`DELETE FROM record_tags WHERE object_type = ? AND object_id = ?`, type, recordId);
      for (const tid of uniqueIds) {
        const tg = this.sql.exec(`SELECT id FROM tags WHERE id = ?`, tid).toArray()[0];
        if (!tg) continue;
        this.sql.exec(
          `INSERT OR IGNORE INTO record_tags (object_type, object_id, tag_id, created_at) VALUES (?, ?, ?, ?)`,
          type,
          recordId,
          tid,
          now,
        );
      }
    });
    this.broadcast({ type: "change", object_type: type, id: recordId, op: "update", actor_id: actor.id });
    return this.tagsForRecords(type, [recordId]).get(recordId) ?? [];
  }

  async bulkTag(type: ObjectType, ids: string[], tagId: string, mode: "add" | "remove", actor: Actor, viewer?: ViewerScope): Promise<{ updated: number; failed: number }> {
    if (type !== "people" && type !== "companies" && type !== "deals") {
      throw new AppError("validation", "Tags are supported on people, companies, and deals");
    }
    const tg = this.sql.exec(`SELECT id FROM tags WHERE id = ?`, tagId).toArray()[0];
    if (!tg) throw new AppError("not_found", "Tag not found");
    const now = Date.now();
    let updated = 0;
    this.ctx.storage.transactionSync(() => {
      for (const id of ids) {
        const exists = this.sql.exec(`SELECT * FROM ${type} WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0];
        if (!exists) continue;
        if (this.isOwnerOnly(viewer) && exists.owner_id !== viewer!.userId) continue;
        if (mode === "add") {
          this.sql.exec(
            `INSERT OR IGNORE INTO record_tags (object_type, object_id, tag_id, created_at) VALUES (?, ?, ?, ?)`,
            type,
            id,
            tagId,
            now,
          );
          updated++;
        } else {
          this.sql.exec(`DELETE FROM record_tags WHERE object_type = ? AND object_id = ? AND tag_id = ?`, type, id, tagId);
          updated++;
        }
      }
    });
    this.broadcast({ type: "change", object_type: type, id: null, op: "update", actor_id: actor.id });
    return { updated, failed: ids.length - updated };
  }

  // ---------------------------------------------------------------- in-app notifications

  async createNotification(input: { user_id: string; type: string; title: string; body?: string; link?: string | null }): Promise<Values> {
    const id = ulid();
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO notifications (id, user_id, type, title, body, link, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.user_id,
      input.type,
      input.title.slice(0, 200),
      (input.body ?? "").slice(0, 500),
      input.link ?? null,
      now,
    );
    this.broadcast({ type: "change", object_type: "notifications", id, op: "create", actor_id: null }, input.user_id);
    return { id, ...input, read_at: null, created_at: now };
  }

  async listNotifications(userId: string, limit = 30): Promise<{ items: Values[]; unread_count: number }> {
    const items = this.rows(
      `SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
      userId,
      Math.min(Math.max(limit, 1), 100),
    );
    // The bell shows "99+" past 99, so counting stops at 100.
    const unread_count = Number(
      this.sql.exec(`SELECT count(*) AS n FROM (SELECT 1 FROM notifications WHERE user_id = ? AND read_at IS NULL LIMIT 100)`, userId).one().n,
    );
    return { items, unread_count };
  }

  async markNotificationRead(userId: string, id?: string): Promise<void> {
    const now = Date.now();
    if (id) {
      this.sql.exec(`UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL`, now, id, userId);
    } else {
      this.sql.exec(`UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL`, now, userId);
    }
    this.broadcast({ type: "change", object_type: "notifications", id: id ?? null, op: "update", actor_id: userId }, userId);
  }

  // ---------------------------------------------------------------- meeting booking links

  async listBookingLinks(): Promise<Values[]> {
    return this.rows(`SELECT * FROM booking_links ORDER BY created_at DESC`).map((r) => ({
      id: r.id,
      name: r.name,
      host_user_id: r.user_id,
      title: r.title,
      description: r.description,
      duration_min: r.duration_min,
      days_of_week: typeof r.days_of_week === "string" ? JSON.parse(r.days_of_week) : r.days_of_week,
      start_hour: r.start_hour,
      end_hour: r.end_hour,
      timezone: r.timezone,
      location: r.location,
      create_deal: Boolean(r.create_deal),
      enabled: Boolean(r.enabled),
      bookings_count: r.bookings_count,
      created_at: r.created_at,
      updated_at: r.updated_at,
    }));
  }

  async createBookingLink(userId: string, input: z.infer<typeof bookingLinkInput>): Promise<{ link: Values; token: string }> {
    const id = ulid();
    const token = randomToken(24);
    const hash = await sha256(token);
    const preview = token.slice(0, 6);
    const name = (input.name?.trim() || input.title).slice(0, 100);
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO booking_links (id, user_id, name, token_hash, token_preview, title, description, duration_min, days_of_week, start_hour, end_hour, timezone, location, create_deal, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      userId,
      name,
      hash,
      preview,
      input.title,
      input.description ?? "",
      input.duration_min ?? 30,
      JSON.stringify(input.days_of_week ?? [1, 2, 3, 4, 5]),
      input.start_hour ?? 9,
      input.end_hour ?? 17,
      input.timezone ?? "UTC",
      input.location ?? "Video call",
      input.create_deal ? 1 : 0,
      input.enabled ? 1 : 0,
      now,
      now,
    );
    const link = {
      id,
      name,
      host_user_id: userId,
      title: input.title,
      description: input.description ?? "",
      duration_min: input.duration_min ?? 30,
      days_of_week: input.days_of_week ?? [1, 2, 3, 4, 5],
      start_hour: input.start_hour ?? 9,
      end_hour: input.end_hour ?? 17,
      timezone: input.timezone ?? "UTC",
      location: input.location ?? "Video call",
      create_deal: Boolean(input.create_deal),
      enabled: Boolean(input.enabled),
      bookings_count: 0,
      created_at: now,
      updated_at: now,
    };
    return { link, token };
  }

  async updateBookingLink(id: string, patch: z.infer<typeof bookingLinkPatch>): Promise<Values> {
    const cur = this.sql.exec(`SELECT * FROM booking_links WHERE id = ?`, id).toArray()[0];
    if (!cur) throw new AppError("not_found", "Booking link not found");
    const now = Date.now();
    const name = (patch.name?.trim() || (cur.name as string)).slice(0, 100);
    const title = patch.title ?? (cur.title as string);
    const description = patch.description ?? (cur.description as string);
    const duration_min = patch.duration_min ?? (cur.duration_min as number);
    const days_of_week = patch.days_of_week ? JSON.stringify(patch.days_of_week) : (cur.days_of_week as string);
    const start_hour = patch.start_hour ?? (cur.start_hour as number);
    const end_hour = patch.end_hour ?? (cur.end_hour as number);
    const timezone = patch.timezone ?? (cur.timezone as string);
    const location = patch.location ?? (cur.location as string);
    const create_deal = patch.create_deal !== undefined ? (patch.create_deal ? 1 : 0) : (cur.create_deal as number);
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (cur.enabled as number);
    this.sql.exec(
      `UPDATE booking_links SET name = ?, title = ?, description = ?, duration_min = ?, days_of_week = ?, start_hour = ?, end_hour = ?, timezone = ?, location = ?, create_deal = ?, enabled = ?, updated_at = ? WHERE id = ?`,
      name,
      title,
      description,
      duration_min,
      days_of_week,
      start_hour,
      end_hour,
      timezone,
      location,
      create_deal,
      enabled,
      now,
      id,
    );
    return {
      id,
      name,
      host_user_id: cur.user_id,
      title,
      description,
      duration_min,
      days_of_week: JSON.parse(days_of_week),
      start_hour,
      end_hour,
      timezone,
      location,
      create_deal: Boolean(create_deal),
      enabled: Boolean(enabled),
      bookings_count: cur.bookings_count,
      updated_at: now,
    };
  }

  async deleteBookingLink(id: string): Promise<void> {
    const res = this.sql.exec(`DELETE FROM booking_links WHERE id = ?`, id);
    if (res.rowsWritten === 0) throw new AppError("not_found", "Booking link not found");
  }

  async getPublicBookingLink(tokenHash: string, now = Date.now()): Promise<{ link: Values; busy: { start_at: number; end_at: number }[] } | null> {
    const row = this.sql.exec(`SELECT * FROM booking_links WHERE token_hash = ? AND enabled = 1`, tokenHash).toArray()[0];
    if (!row) return null;
    const busy = this.rows(
      `SELECT start_at, end_at FROM bookings WHERE host_user_id = ? AND end_at > ? AND start_at < ? ORDER BY start_at ASC`,
      row.user_id,
      now,
      now + 15 * DAY,
    ).map((b) => ({ start_at: Number(b.start_at), end_at: Number(b.end_at) }));
    return {
      link: {
        id: row.id,
        host_user_id: row.user_id,
        title: row.title,
        description: row.description,
        duration_min: row.duration_min,
        days_of_week: JSON.parse(row.days_of_week as string),
        start_hour: row.start_hour,
        end_hour: row.end_hour,
        timezone: row.timezone,
        location: row.location,
      },
      busy,
    };
  }

  async submitBooking(
    tokenHash: string,
    input: z.infer<typeof publicBookingSubmitInput>,
  ): Promise<{ booking: Values; link: Values; person_id: string; deal_id: string | null; host_user_id: string }> {
    const row = this.sql.exec(`SELECT * FROM booking_links WHERE token_hash = ? AND enabled = 1`, tokenHash).toArray()[0];
    if (!row) throw new AppError("not_found", "Booking link not found");

    const now = Date.now();
    const durationMs = Number(row.duration_min) * 60_000;
    const startAt = input.start_at;
    const endAt = startAt + durationMs;
    if (startAt < now - 60_000 || startAt > now + 31 * DAY) {
      throw new AppError("validation", "Choose an upcoming time slot within the next 30 days");
    }
    // Only the link's own slots: right weekday, inside its hours (in its time zone), on its grid.
    const rules = {
      days_of_week: JSON.parse(String(row.days_of_week ?? "[1,2,3,4,5]")) as number[],
      start_hour: Number(row.start_hour),
      end_hour: Number(row.end_hour),
      duration_min: Number(row.duration_min),
      timezone: String(row.timezone || "UTC"),
    };
    if (!isValidSlot(rules, startAt)) throw new AppError("validation", "That time isn't one of this link's available slots. Please pick another.");
    // A link can't be used to flood a calendar (or send confirmation emails) without limit.
    const today = Number(
      this.sql.exec(`SELECT count(*) AS n FROM bookings WHERE link_id = ? AND created_at > ?`, row.id, now - DAY).one().n,
    );
    if (today >= MAX_BOOKINGS_PER_LINK_PER_DAY) throw new AppError("rate_limited", "This booking page has reached today's limit. Please try again tomorrow.");

    const hostUserId = row.user_id as string;
    const email = input.email.trim().toLowerCase();
    const guestName = input.name.trim();
    const [firstName, lastName] = splitName(guestName, email);
    const companyName = input.company?.trim() || null;

    let personId = "";
    let companyId: string | null = null;
    let dealId: string | null = null;
    const bookingId = ulid();

    this.ctx.storage.transactionSync(() => {
      const conflict = this.sql
        .exec(`SELECT id FROM bookings WHERE host_user_id = ? AND start_at < ? AND end_at > ? LIMIT 1`, hostUserId, endAt, startAt)
        .toArray()[0];
      if (conflict) throw new AppError("conflict", "That time slot was just booked. Please pick another time.");

      const domain = !FREEMAIL.has(email.split("@")[1] ?? "") ? email.split("@")[1] : null;
      if (domain) {
        const co = this.sql.exec(`SELECT id FROM companies WHERE domain = ? AND deleted_at IS NULL`, domain).toArray()[0];
        if (co) companyId = co.id as string;
      }
      if (!companyId && companyName) {
        const co = this.sql.exec(`SELECT id FROM companies WHERE lower(name) = lower(?) AND deleted_at IS NULL`, companyName).toArray()[0];
        if (co) companyId = co.id as string;
      }
      if (!companyId && (companyName || domain)) {
        companyId = ulid();
        const coName = companyName || domain!;
        this.sql.exec(
          `INSERT INTO companies (id, name, domain, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
          companyId,
          coName,
          domain,
          hostUserId,
          now,
          now,
        );
        this.index("companies", companyId);
        this.event("created", "companies", companyId, null, { name: coName, source: "booking" });
      }

      const existingPerson = this.sql.exec(`SELECT id, company_id FROM people WHERE email = ? AND deleted_at IS NULL`, email).toArray()[0];
      if (existingPerson) {
        personId = existingPerson.id as string;
        if (!companyId && existingPerson.company_id) companyId = existingPerson.company_id as string;
      } else {
        personId = ulid();
        this.sql.exec(
          `INSERT INTO people (id, first_name, last_name, email, company_id, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          personId,
          firstName,
          lastName,
          email,
          companyId,
          hostUserId,
          now,
          now,
        );
        this.index("people", personId);
        this.event("created", "people", personId, null, { first_name: firstName, email, source: "booking" });
      }

      if (row.create_deal) {
        const pipelineId = this.sql.exec(`SELECT id FROM pipelines ORDER BY position LIMIT 1`).toArray()[0]?.id as string | undefined;
        const stageId = pipelineId
          ? (this.sql.exec(`SELECT id FROM stages WHERE pipeline_id = ? ORDER BY position LIMIT 1`, pipelineId).toArray()[0]?.id as string | undefined)
          : undefined;
        if (pipelineId && stageId) {
          dealId = ulid();
          const dealName = `${companyName ?? guestName} — ${row.title}`.slice(0, 200);
          this.sql.exec(
            `INSERT INTO deals (id, name, pipeline_id, stage_id, company_id, person_id, owner_id, stage_changed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            dealId,
            dealName,
            pipelineId,
            stageId,
            companyId,
            personId,
            hostUserId,
            now,
            now,
            now,
          );
          this.index("deals", dealId);
          this.event("created", "deals", dealId, null, { name: dealName, source: "booking" });
        }
      }

      this.sql.exec(
        `INSERT INTO bookings (id, link_id, host_user_id, person_id, deal_id, guest_name, guest_email, start_at, end_at, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        bookingId,
        row.id,
        hostUserId,
        personId,
        dealId,
        guestName,
        email,
        startAt,
        endAt,
        input.notes ?? "",
        now,
      );
      this.sql.exec(`UPDATE booking_links SET bookings_count = bookings_count + 1, updated_at = ? WHERE id = ?`, now, row.id);

      const links: [string, string][] = [["people", personId]];
      if (companyId) links.push(["companies", companyId]);
      if (dealId) links.push(["deals", dealId]);
      const bodyParts = [
        `Meeting booked via "${row.title}" (${row.duration_min} min · ${row.location})`,
        `When: ${new Date(startAt).toUTCString()}`,
        `Guest: ${guestName} <${email}>`,
        input.notes ? `Notes: ${input.notes}` : "",
      ].filter(Boolean);
      this.insertActivity(
        {
          type: "meeting",
          subject: `${row.title} with ${guestName}`,
          body: bodyParts.join("\n"),
          direction: "inbound",
          occurred_at: startAt,
          actor_id: hostUserId,
          source: "booking",
          metadata: { booking_id: bookingId, start_at: startAt, end_at: endAt, location: row.location },
        },
        links,
      );
    });

    const wid = this.workspaceId();
    await this.createNotification({
      user_id: hostUserId,
      type: "booking_created",
      title: `New meeting: ${guestName}`,
      body: `${row.title} on ${new Date(startAt).toUTCString()}`,
      link: wid ? `/w/${wid}/people/${personId}` : null,
    });
    this.broadcast({ type: "change", object_type: "people", id: personId, op: "create", actor_id: null });
    if (dealId) this.broadcast({ type: "change", object_type: "deals", id: dealId, op: "create", actor_id: null });

    return {
      booking: {
        id: bookingId,
        guest_name: guestName,
        guest_email: email,
        start_at: startAt,
        end_at: endAt,
        notes: input.notes ?? "",
      },
      link: {
        id: row.id,
        title: row.title,
        duration_min: row.duration_min,
        location: row.location,
        timezone: row.timezone,
      },
      person_id: personId,
      deal_id: dealId,
      host_user_id: hostUserId,
    };
  }

  // ---------------------------------------------------------------- Slack & Teams chat alerts

  async listChatAlerts(): Promise<Values[]> {
    return this.rows(`SELECT * FROM chat_alerts ORDER BY created_at DESC`).map((r) => ({
      ...r,
      events: typeof r.events === "string" ? JSON.parse(r.events) : r.events,
      enabled: Boolean(r.enabled),
    }));
  }

  async createChatAlert(input: z.infer<typeof chatAlertInput>, actor: Actor): Promise<Values> {
    const id = ulid();
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO chat_alerts (id, name, provider, url, events, enabled, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name,
      input.provider,
      input.url,
      JSON.stringify(input.events),
      input.enabled ? 1 : 0,
      actor.id,
      now,
      now,
    );
    return {
      id,
      name: input.name,
      provider: input.provider,
      url: input.url,
      events: input.events,
      enabled: Boolean(input.enabled),
      last_status: null,
      last_at: null,
      created_by: actor.id,
      created_at: now,
      updated_at: now,
    };
  }

  async updateChatAlert(id: string, patch: z.infer<typeof chatAlertPatch>): Promise<Values> {
    const cur = this.sql.exec(`SELECT * FROM chat_alerts WHERE id = ?`, id).toArray()[0];
    if (!cur) throw new AppError("not_found", "Alert not found");
    const name = patch.name ?? (cur.name as string);
    const provider = patch.provider ?? (cur.provider as string);
    const url = patch.url ?? (cur.url as string);
    const events = patch.events ? JSON.stringify(patch.events) : (cur.events as string);
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (cur.enabled as number);
    const now = Date.now();
    this.sql.exec(
      `UPDATE chat_alerts SET name = ?, provider = ?, url = ?, events = ?, enabled = ?, updated_at = ? WHERE id = ?`,
      name,
      provider,
      url,
      events,
      enabled,
      now,
      id,
    );
    return { id, name, provider, url, events: JSON.parse(events), enabled: Boolean(enabled), last_status: cur.last_status, last_at: cur.last_at, updated_at: now };
  }

  async deleteChatAlert(id: string): Promise<void> {
    const res = this.sql.exec(`DELETE FROM chat_alerts WHERE id = ?`, id);
    if (res.rowsWritten === 0) throw new AppError("not_found", "Alert not found");
  }

  async matchingChatAlerts(event: ChatAlertEvent): Promise<{ id: string; provider: "slack" | "teams"; url: string }[]> {
    return this.rows(`SELECT id, provider, url, events FROM chat_alerts WHERE enabled = 1`)
      .filter((r) => Array.isArray(r.events) && (r.events as string[]).includes(event))
      .map((r) => ({ id: r.id as string, provider: r.provider as "slack" | "teams", url: r.url as string }));
  }

  async recordChatAlertResult(id: string, status: number): Promise<void> {
    this.sql.exec(`UPDATE chat_alerts SET last_status = ?, last_at = ? WHERE id = ?`, status, Date.now(), id);
  }

  // ---------------------------------------------------------------- workspace onboarding checklist

  async onboardingStatus(): Promise<Values> {
    const dismissed = this.sql.exec(`SELECT value FROM meta WHERE key = 'onboarding_dismissed'`).toArray()[0]?.value === "1";
    // Runs on every Today load: only whether anything exists, never how many.
    const any = (sql: string) => this.sql.exec(`SELECT EXISTS (${sql}) AS x`).one().x === 1;
    const contacts = any(`SELECT 1 FROM people WHERE deleted_at IS NULL`);
    const deals = any(`SELECT 1 FROM deals WHERE deleted_at IS NULL`);
    const formsOrQuotes =
      any(`SELECT 1 FROM lead_forms`) || any(`SELECT 1 FROM quotes WHERE deleted_at IS NULL`) || any(`SELECT 1 FROM booking_links`);
    const automationsOrExtras =
      any(`SELECT 1 FROM automations`) || any(`SELECT 1 FROM sequences`) || any(`SELECT 1 FROM chat_alerts`) || any(`SELECT 1 FROM tags`);
    const captureReplies = this.sql.exec(`SELECT value FROM meta WHERE key = 'capture_replies'`).toArray()[0]?.value === "1";
    return {
      dismissed,
      has_contacts: contacts,
      has_deals: deals,
      has_forms_or_quotes: formsOrQuotes,
      has_automation: automationsOrExtras,
      capture_replies: captureReplies,
    };
  }

  async dismissOnboarding(): Promise<{ dismissed: boolean }> {
    this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('onboarding_dismissed', '1')`);
    return { dismissed: true };
  }

  // ---------------------------------------------------------------- owner-only visibility & rep offboarding

  private getVisibilityModeSync(): "workspace" | "owner_only" {
    return getVisibilityMode(this.sql);
  }

  private isOwnerOnly(viewer?: ViewerScope): boolean {
    return isOwnerOnlyMode(this.sql, viewer);
  }

  private assertVisibleTo(type: ObjectType, row: Row, viewer?: ViewerScope): void {
    assertRowVisibleTo(this.sql, type, row, viewer);
  }

  async visibilityMode(): Promise<{ visibility_mode: "workspace" | "owner_only" }> {
    return { visibility_mode: this.getVisibilityModeSync() };
  }

  async setVisibilityMode(mode: "workspace" | "owner_only", actor: Actor): Promise<{ visibility_mode: "workspace" | "owner_only" }> {
    this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('visibility_mode', ?)`, mode);
    this.event("visibility_mode_changed", "workspace", null, actor.id, { visibility_mode: mode });
    return { visibility_mode: mode };
  }

  async reassignOwner(
    fromUserId: string,
    toUserId: string,
    actor: Actor,
  ): Promise<{ people: number; companies: number; deals: number; tasks: number; records: number; forms: number }> {
    if (fromUserId === toUserId) throw new AppError("validation", "Choose a different teammate to reassign records to.");
    const now = Date.now();
    const counts = { people: 0, companies: 0, deals: 0, tasks: 0, records: 0, forms: 0 };
    this.ctx.storage.transactionSync(() => {
      counts.people = this.sql.exec(`UPDATE people SET owner_id = ?, updated_at = ?, version = version + 1 WHERE owner_id = ? AND deleted_at IS NULL`, toUserId, now, fromUserId).rowsWritten;
      counts.companies = this.sql.exec(`UPDATE companies SET owner_id = ?, updated_at = ?, version = version + 1 WHERE owner_id = ? AND deleted_at IS NULL`, toUserId, now, fromUserId).rowsWritten;
      counts.deals = this.sql.exec(`UPDATE deals SET owner_id = ?, updated_at = ?, version = version + 1 WHERE owner_id = ? AND deleted_at IS NULL`, toUserId, now, fromUserId).rowsWritten;
      counts.tasks = this.sql.exec(`UPDATE tasks SET assignee_id = ?, updated_at = ?, version = version + 1 WHERE assignee_id = ? AND deleted_at IS NULL AND done_at IS NULL`, toUserId, now, fromUserId).rowsWritten;
      counts.records = this.sql.exec(`UPDATE records SET owner_id = ?, updated_at = ?, version = version + 1 WHERE owner_id = ? AND deleted_at IS NULL`, toUserId, now, fromUserId).rowsWritten;
      counts.forms = this.sql.exec(`UPDATE lead_forms SET owner_id = ?, updated_at = ? WHERE owner_id = ?`, toUserId, now, fromUserId).rowsWritten;
      this.event("member_records_reassigned", "members", fromUserId, actor.id, { from_user_id: fromUserId, to_user_id: toUserId, ...counts });
    });
    this.dashboardCache.clear();
    for (const t of ["people", "companies", "deals", "tasks", "records"] as const) {
      if (counts[t] > 0) this.broadcast({ type: "change", object_type: t, id: null, op: "update", actor_id: actor.id });
    }
    return counts;
  }

  // ---------------------------------------------------------------- automated lead routing

  async listRoutingRules(): Promise<Values[]> {
    return this.rows(`SELECT * FROM lead_routing_rules ORDER BY position ASC, created_at ASC`).map((r) => ({
      ...r,
      enabled: Boolean(r.enabled),
      assignee_ids: typeof r.assignee_ids === "string" ? JSON.parse(r.assignee_ids) : r.assignee_ids,
    }));
  }

  async createRoutingRule(input: z.infer<typeof leadRoutingRuleInput>, actor: Actor): Promise<Values> {
    const id = ulid();
    const now = Date.now();
    const pos = input.position ?? Number(this.sql.exec(`SELECT coalesce(max(position), -1) + 1 AS n FROM lead_routing_rules`).one().n);
    this.sql.exec(
      `INSERT INTO lead_routing_rules (id, name, enabled, position, mode, apply_to, match_field, match_op, match_value, assignee_ids, cursor_index, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      id,
      input.name,
      input.enabled ? 1 : 0,
      pos,
      input.mode,
      input.apply_to,
      input.match_field,
      input.match_op,
      input.match_value ?? "",
      JSON.stringify(input.assignee_ids),
      now,
      now,
    );
    this.event("created", "lead_routing_rules", id, actor.id, { name: input.name });
    return {
      id,
      name: input.name,
      enabled: Boolean(input.enabled),
      position: pos,
      mode: input.mode,
      apply_to: input.apply_to,
      match_field: input.match_field,
      match_op: input.match_op,
      match_value: input.match_value ?? "",
      assignee_ids: input.assignee_ids,
      cursor_index: 0,
      created_at: now,
      updated_at: now,
    };
  }

  async updateRoutingRule(id: string, patch: z.infer<typeof leadRoutingRulePatch>): Promise<Values> {
    const cur = this.sql.exec(`SELECT * FROM lead_routing_rules WHERE id = ?`, id).toArray()[0];
    if (!cur) throw new AppError("not_found", "Routing rule not found");
    const now = Date.now();
    const name = patch.name ?? (cur.name as string);
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (cur.enabled as number);
    const position = patch.position ?? (cur.position as number);
    const mode = patch.mode ?? (cur.mode as string);
    const apply_to = patch.apply_to ?? (cur.apply_to as string);
    const match_field = patch.match_field ?? (cur.match_field as string);
    const match_op = patch.match_op ?? (cur.match_op as string);
    const match_value = patch.match_value ?? (cur.match_value as string);
    const assignee_ids = patch.assignee_ids ? JSON.stringify(patch.assignee_ids) : (cur.assignee_ids as string);
    this.sql.exec(
      `UPDATE lead_routing_rules SET name = ?, enabled = ?, position = ?, mode = ?, apply_to = ?, match_field = ?, match_op = ?, match_value = ?, assignee_ids = ?, updated_at = ? WHERE id = ?`,
      name,
      enabled,
      position,
      mode,
      apply_to,
      match_field,
      match_op,
      match_value,
      assignee_ids,
      now,
      id,
    );
    return {
      id,
      name,
      enabled: Boolean(enabled),
      position,
      mode,
      apply_to,
      match_field,
      match_op,
      match_value,
      assignee_ids: JSON.parse(assignee_ids),
      cursor_index: cur.cursor_index,
      updated_at: now,
    };
  }

  async deleteRoutingRule(id: string): Promise<void> {
    const res = this.sql.exec(`DELETE FROM lead_routing_rules WHERE id = ?`, id);
    if (res.rowsWritten === 0) throw new AppError("not_found", "Routing rule not found");
  }

  private pickRoutedOwner(applyTo: "forms" | "deals" | "people", context: Record<string, unknown>): string | null {
    const rules = this.sql
      .exec(`SELECT * FROM lead_routing_rules WHERE enabled = 1 AND apply_to IN ('all', ?) ORDER BY position ASC, created_at ASC`, applyTo)
      .toArray();
    for (const r of rules) {
      const assignees = JSON.parse((r.assignee_ids as string) || "[]") as string[];
      if (!assignees.length) continue;
      const field = r.match_field as string;
      const op = r.match_op as string;
      const expected = String(r.match_value ?? "").trim().toLowerCase();
      if (field !== "any" && expected) {
        const raw = context[field];
        const actual = raw == null ? "" : String(raw).trim().toLowerCase();
        if (!actual) continue;
        if (op === "eq" && actual !== expected) continue;
        if (op === "starts_with" && !actual.startsWith(expected)) continue;
        if (op === "contains" && !actual.includes(expected)) continue;
      }
      if (r.mode === "round_robin") {
        const idx = Number(r.cursor_index ?? 0);
        const picked = assignees[idx % assignees.length];
        this.sql.exec(`UPDATE lead_routing_rules SET cursor_index = ?, updated_at = ? WHERE id = ?`, (idx + 1) % assignees.length, Date.now(), r.id);
        return picked;
      }
      return assignees[0];
    }
    return null;
  }

  // ---------------------------------------------------------------- stage checklists & call playbooks

  async listStagePlaybooks(): Promise<Values[]> {
    return this.rows(`SELECT * FROM stage_playbooks`).map((r) => ({
      stage_id: r.stage_id,
      guidance: r.guidance,
      items: typeof r.items === "string" ? JSON.parse(r.items) : r.items,
      updated_at: r.updated_at,
    }));
  }

  async upsertStagePlaybook(stageId: string, input: z.infer<typeof stagePlaybookInput>, actor: Actor): Promise<Values> {
    const stage = this.sql.exec(`SELECT id FROM stages WHERE id = ?`, stageId).toArray()[0];
    if (!stage) throw new AppError("not_found", "Stage not found");
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO stage_playbooks (stage_id, guidance, items, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(stage_id) DO UPDATE SET guidance = excluded.guidance, items = excluded.items, updated_at = excluded.updated_at`,
      stageId,
      input.guidance ?? "",
      JSON.stringify(input.items ?? []),
      now,
    );
    this.event("updated", "pipelines", stageId, actor.id, { playbook_items: input.items.length });
    this.broadcast({ type: "change", object_type: "pipelines", id: stageId, op: "update", actor_id: actor.id });
    return { stage_id: stageId, guidance: input.guidance ?? "", items: input.items ?? [], updated_at: now };
  }

  async getDealPlaybook(dealId: string, viewer?: ViewerScope): Promise<Values> {
    const deal = assertRecordVisibleTo(this.sql, "deals", dealId, viewer);
    const stageId = deal.stage_id as string;
    const stage = this.sql.exec(`SELECT id, name FROM stages WHERE id = ?`, stageId).toArray()[0];
    const pb = this.sql.exec(`SELECT * FROM stage_playbooks WHERE stage_id = ?`, stageId).toArray()[0];
    const items = pb ? (JSON.parse(pb.items as string) as { id: string; label: string; required: boolean }[]) : [];
    const checkedRows = this.rows(`SELECT item_id, checked_by, checked_at FROM deal_checklist_progress WHERE deal_id = ? AND stage_id = ?`, dealId, stageId);
    const checkedMap = new Map(checkedRows.map((r) => [r.item_id as string, { checked_by: r.checked_by, checked_at: r.checked_at }]));
    const enriched = items.map((it) => ({
      ...it,
      checked: checkedMap.has(it.id),
      checked_by: checkedMap.get(it.id)?.checked_by ?? null,
      checked_at: checkedMap.get(it.id)?.checked_at ?? null,
    }));
    return {
      deal_id: dealId,
      stage_id: stageId,
      stage_name: stage?.name ?? "",
      guidance: (pb?.guidance as string) ?? "",
      items: enriched,
      completed: enriched.filter((i) => i.checked).length,
      total: enriched.length,
    };
  }

  async toggleDealChecklistItem(dealId: string, stageId: string, itemId: string, checked: boolean, actor: Actor, viewer?: ViewerScope): Promise<Values> {
    assertRecordVisibleTo(this.sql, "deals", dealId, viewer);
    if (checked) {
      this.sql.exec(
        `INSERT OR REPLACE INTO deal_checklist_progress (deal_id, stage_id, item_id, checked_by, checked_at) VALUES (?, ?, ?, ?, ?)`,
        dealId,
        stageId,
        itemId,
        actor.id,
        Date.now(),
      );
    } else {
      this.sql.exec(`DELETE FROM deal_checklist_progress WHERE deal_id = ? AND stage_id = ? AND item_id = ?`, dealId, stageId, itemId);
    }
    this.broadcast({ type: "change", object_type: "deals", id: dealId, op: "update", actor_id: actor.id });
    return this.getDealPlaybook(dealId, viewer);
  }

  // ---------------------------------------------------------------- team leaderboard

  async teamLeaderboard(opts: { days?: number; currency?: string; pipeline_id?: string }, now = Date.now()): Promise<Values> {
    const days = Math.min(Math.max(opts.days ?? 30, 1), 365);
    const since = now - days * DAY;
    const currency =
      opts.currency ??
      (this.sql.exec(`SELECT currency FROM deals WHERE deleted_at IS NULL GROUP BY currency ORDER BY count(*) DESC LIMIT 1`).toArray()[0]?.currency as string | undefined) ??
      "USD";
    const pipeSql = opts.pipeline_id ? "AND d.pipeline_id = ?" : "";
    const pipeArg = opts.pipeline_id ? [opts.pipeline_id] : [];

    const closed = this.rows(
      `SELECT d.owner_id,
         sum(CASE WHEN s.kind = 'won' THEN 1 ELSE 0 END) AS won_count,
         coalesce(sum(CASE WHEN s.kind = 'won' AND d.currency = ? THEN d.amount_minor ELSE 0 END), 0) AS won_minor,
         sum(CASE WHEN s.kind = 'lost' THEN 1 ELSE 0 END) AS lost_count,
         avg(CASE WHEN s.kind = 'won' THEN (coalesce(d.closed_at, d.stage_changed_at, d.updated_at) - d.created_at) / 86400000.0 END) AS avg_cycle_days
       FROM deals d JOIN stages s ON s.id = d.stage_id
       WHERE d.deleted_at IS NULL AND d.owner_id IS NOT NULL AND s.kind <> 'open'
         AND coalesce(d.closed_at, d.stage_changed_at, d.updated_at) >= ? ${pipeSql}
       GROUP BY d.owner_id`,
      currency,
      since,
      ...pipeArg,
    );
    const open = this.rows(
      `SELECT d.owner_id,
         count(*) AS open_count,
         coalesce(sum(CASE WHEN d.currency = ? THEN d.amount_minor ELSE 0 END), 0) AS open_minor,
         coalesce(sum(CASE WHEN d.currency = ? THEN d.amount_minor * s.probability / 100.0 ELSE 0 END), 0) AS weighted_open_minor
       FROM deals d JOIN stages s ON s.id = d.stage_id
       WHERE d.deleted_at IS NULL AND d.owner_id IS NOT NULL AND s.kind = 'open' ${pipeSql}
       GROUP BY d.owner_id`,
      currency,
      currency,
      ...pipeArg,
    );
    const activities = this.rows(
      `SELECT actor_id AS owner_id, count(*) AS activities_count
       FROM activities WHERE deleted_at IS NULL AND type <> 'system' AND actor_id IS NOT NULL AND occurred_at >= ?
       GROUP BY actor_id`,
      since,
    );
    const tasksDone = this.rows(
      `SELECT assignee_id AS owner_id, count(*) AS tasks_completed
       FROM tasks WHERE deleted_at IS NULL AND assignee_id IS NOT NULL AND done_at >= ?
       GROUP BY assignee_id`,
      since,
    );

    const d = new Date(now);
    const monthPeriod = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    const quarterPeriod = `${d.getUTCFullYear()}-Q${Math.floor(d.getUTCMonth() / 3) + 1}`;
    const goals = this.rows(
      `SELECT owner_id, target_minor, period FROM revenue_goals WHERE currency = ? AND owner_id IS NOT NULL AND period IN (?, ?) ORDER BY period ASC`,
      currency,
      monthPeriod,
      quarterPeriod,
    );

    const byOwner: Record<string, Values> = {};
    const ensure = (uid: string) =>
      (byOwner[uid] ??= {
        owner_id: uid,
        won_count: 0,
        won_minor: 0,
        lost_count: 0,
        win_rate: null,
        open_count: 0,
        open_minor: 0,
        weighted_open_minor: 0,
        avg_cycle_days: null,
        activities_count: 0,
        tasks_completed: 0,
        target_minor: null,
        attainment_pct: null,
      });

    for (const r of closed) {
      const e = ensure(r.owner_id as string);
      const w = Number(r.won_count ?? 0);
      const l = Number(r.lost_count ?? 0);
      e.won_count = w;
      e.won_minor = Number(r.won_minor ?? 0);
      e.lost_count = l;
      e.win_rate = w + l > 0 ? w / (w + l) : null;
      e.avg_cycle_days = r.avg_cycle_days != null ? Number(r.avg_cycle_days) : null;
    }
    for (const r of open) {
      const e = ensure(r.owner_id as string);
      e.open_count = Number(r.open_count ?? 0);
      e.open_minor = Number(r.open_minor ?? 0);
      e.weighted_open_minor = Math.round(Number(r.weighted_open_minor ?? 0));
    }
    for (const r of activities) {
      ensure(r.owner_id as string).activities_count = Number(r.activities_count ?? 0);
    }
    for (const r of tasksDone) {
      ensure(r.owner_id as string).tasks_completed = Number(r.tasks_completed ?? 0);
    }
    for (const g of goals) {
      const e = ensure(g.owner_id as string);
      if (e.target_minor == null) {
        const target = Number(g.target_minor ?? 0);
        e.target_minor = target;
        e.attainment_pct = target > 0 ? Math.round(((e.won_minor as number) / target) * 100) : null;
      }
    }
    return { currency, days, stats: byOwner };
  }

  // ---------------------------------------------------------------- quote revisions & expiry nudges

  async createQuoteRevision(id: string, actor: Actor): Promise<Values> {
    const q = await this.getQuote(id);
    const groupId = (q.revision_group_id as string | null) ?? (q.id as string);
    if (!q.revision_group_id) {
      this.sql.exec(`UPDATE quotes SET revision_group_id = ? WHERE id = ?`, groupId, q.id as string);
    }
    const maxRev = Number(
      this.sql.exec(`SELECT coalesce(max(revision_number), 1) AS m FROM quotes WHERE revision_group_id = ? AND deleted_at IS NULL`, groupId).one().m,
    );
    const created = await this.createQuote(
      {
        deal_id: q.deal_id as string,
        title: q.title as string | null,
        valid_until: (q.valid_until as string | null) ?? null,
        discount_bp: q.discount_bp as number,
        tax_bp: q.tax_bp as number,
        tax_label: q.tax_label as string | null,
        notes: q.notes as string | null,
        terms: q.terms as string | null,
        lines: (q.lines as Values[]).map((l) => ({
          product_id: (l.product_id as string | null) ?? null,
          name: l.name as string,
          description: l.description as string | null,
          quantity_milli: l.quantity_milli as number,
          unit_price_minor: l.unit_price_minor as number,
          discount_bp: l.discount_bp as number,
        })),
      },
      actor,
    );
    this.sql.exec(`UPDATE quotes SET revision_group_id = ?, revision_number = ? WHERE id = ?`, groupId, maxRev + 1, created.id as string);
    // Links to earlier revisions stop working: a customer must not accept an outdated price.
    this.sql.exec(
      `UPDATE quotes SET share_enabled = 0, updated_at = ? WHERE revision_group_id = ? AND id <> ? AND share_enabled = 1 AND status NOT IN ('accepted', 'declined')`,
      Date.now(),
      groupId,
      created.id as string,
    );
    return this.getQuote(created.id as string);
  }

  async listQuoteRevisions(id: string): Promise<Values[]> {
    const q = this.sql.exec(`SELECT id, revision_group_id FROM quotes WHERE id = ? AND deleted_at IS NULL`, id).toArray()[0];
    if (!q) throw new AppError("not_found", "Quote not found");
    const groupId = (q.revision_group_id as string | null) ?? (q.id as string);
    return this.rows(
      `SELECT id, number, revision_number, title, status, currency, total_minor, valid_until, decided_at, created_at
       FROM quotes WHERE (revision_group_id = ? OR id = ?) AND deleted_at IS NULL
       ORDER BY revision_number DESC, number DESC`,
      groupId,
      id,
    );
  }

  async listExpiringQuotes(now = Date.now(), withinDays = 3): Promise<Values[]> {
    const today = latestDateOnEarth(now);
    const until = new Date(now + withinDays * DAY).toISOString().slice(0, 10);
    const rows = this.rows(
      `SELECT q.id, q.number, q.title, q.valid_until, q.currency, q.total_minor, q.sent_to, q.share_enabled, q.created_by,
              d.name AS deal_name, d.owner_id, p.email AS person_email, p.first_name, p.last_name
       FROM quotes q
       JOIN deals d ON d.id = q.deal_id AND d.deleted_at IS NULL
       LEFT JOIN people p ON p.id = d.person_id AND p.deleted_at IS NULL
       WHERE q.deleted_at IS NULL AND q.status = 'sent' AND q.expiry_nudged_at IS NULL
         AND q.valid_until IS NOT NULL AND q.valid_until >= ? AND q.valid_until <= ?
       ORDER BY q.valid_until ASC LIMIT 50`,
      today,
      until,
    );
    return rows
      .map((r) => {
        const email = (r.sent_to as string | null) || (r.person_email as string | null);
        // Erased people leave "[erased]" behind: only real addresses get a reminder.
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
        return {
          id: r.id,
          number: r.number,
          title: r.title,
          deal_name: r.deal_name,
          valid_until: r.valid_until,
          currency: r.currency,
          total_minor: r.total_minor,
          recipient_email: email,
          recipient_name: [r.first_name, r.last_name].filter(Boolean).join(" ") || null,
          owner_id: (r.owner_id as string | null) ?? (r.created_by as string | null) ?? null,
          share_enabled: Boolean(r.share_enabled),
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }

  /** Claim a quote's expiry reminder before sending it; false if another run already did. */
  async markQuoteExpiryNudged(id: string, now = Date.now()): Promise<boolean> {
    return this.sql.exec(`UPDATE quotes SET expiry_nudged_at = ? WHERE id = ? AND expiry_nudged_at IS NULL`, now, id).rowsWritten > 0;
  }

  /** The reminder couldn't be sent: let the next run try again. */
  async unmarkQuoteExpiryNudged(id: string): Promise<void> {
    this.sql.exec(`UPDATE quotes SET expiry_nudged_at = NULL WHERE id = ?`, id);
  }

  // ---------------------------------------------------------------- scheduled report emails

  async listReportSchedules(viewer?: ViewerScope): Promise<Values[]> {
    const ownerOnly = this.isOwnerOnly(viewer);
    const rows = ownerOnly
      ? this.rows(
          `SELECT rs.*, r.name AS report_name, r.spec AS report_spec
           FROM report_schedules rs JOIN reports r ON r.id = rs.report_id
           WHERE rs.created_by = ?
           ORDER BY rs.created_at DESC`,
          viewer!.userId,
        )
      : this.rows(
          `SELECT rs.*, r.name AS report_name, r.spec AS report_spec
           FROM report_schedules rs JOIN reports r ON r.id = rs.report_id
           ORDER BY rs.created_at DESC`,
        );
    return rows.map((r) => ({
      id: r.id,
      report_id: r.report_id,
      report_name: r.report_name,
      report_spec: typeof r.report_spec === "string" ? JSON.parse(r.report_spec) : r.report_spec,
      name: r.name,
      recipients: typeof r.recipients === "string" ? JSON.parse(r.recipients) : r.recipients,
      cadence: r.cadence,
      day_of_week: r.day_of_week,
      hour_utc: r.hour_utc,
      timezone: r.timezone ?? "UTC",
      enabled: Boolean(r.enabled),
      last_sent_at: r.last_sent_at,
      created_by: r.created_by,
      created_at: r.created_at,
      updated_at: r.updated_at,
    }));
  }

  async createReportSchedule(input: z.infer<typeof reportScheduleInput>, actor: Actor): Promise<Values> {
    const rep = this.sql.exec(`SELECT id, name, spec FROM reports WHERE id = ?`, input.report_id).toArray()[0];
    if (!rep) throw new AppError("not_found", "Saved report not found");
    const id = ulid();
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO report_schedules (id, report_id, name, recipients, cadence, day_of_week, hour_utc, timezone, enabled, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.report_id,
      input.name,
      JSON.stringify(input.recipients),
      input.cadence,
      input.day_of_week,
      input.hour_utc,
      input.timezone,
      input.enabled ? 1 : 0,
      actor.id,
      now,
      now,
    );
    return {
      id,
      report_id: input.report_id,
      report_name: rep.name,
      report_spec: JSON.parse(rep.spec as string),
      name: input.name,
      recipients: input.recipients,
      cadence: input.cadence,
      day_of_week: input.day_of_week,
      hour_utc: input.hour_utc,
      timezone: input.timezone,
      enabled: Boolean(input.enabled),
      last_sent_at: null,
      created_by: actor.id,
      created_at: now,
      updated_at: now,
    };
  }

  async updateReportSchedule(id: string, patch: z.infer<typeof reportSchedulePatch>): Promise<Values> {
    const cur = this.sql.exec(`SELECT * FROM report_schedules WHERE id = ?`, id).toArray()[0];
    if (!cur) throw new AppError("not_found", "Report schedule not found");
    const now = Date.now();
    const name = patch.name ?? (cur.name as string);
    const recipients = patch.recipients ? JSON.stringify(patch.recipients) : (cur.recipients as string);
    const cadence = patch.cadence ?? (cur.cadence as string);
    const day_of_week = patch.day_of_week ?? (cur.day_of_week as number);
    const hour_utc = patch.hour_utc ?? (cur.hour_utc as number);
    const timezone = patch.timezone ?? (cur.timezone as string);
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (cur.enabled as number);
    this.sql.exec(
      `UPDATE report_schedules SET name = ?, recipients = ?, cadence = ?, day_of_week = ?, hour_utc = ?, timezone = ?, enabled = ?, updated_at = ? WHERE id = ?`,
      name,
      recipients,
      cadence,
      day_of_week,
      hour_utc,
      timezone,
      enabled,
      now,
      id,
    );
    return {
      id,
      report_id: cur.report_id,
      name,
      recipients: JSON.parse(recipients),
      cadence,
      day_of_week,
      hour_utc,
      enabled: Boolean(enabled),
      last_sent_at: cur.last_sent_at,
      updated_at: now,
    };
  }

  async deleteReportSchedule(id: string): Promise<void> {
    const res = this.sql.exec(`DELETE FROM report_schedules WHERE id = ?`, id);
    if (res.rowsWritten === 0) throw new AppError("not_found", "Report schedule not found");
  }

  async markReportScheduleSent(id: string, now = Date.now()): Promise<void> {
    this.sql.exec(`UPDATE report_schedules SET last_sent_at = ?, updated_at = ? WHERE id = ?`, now, now, id);
  }

  // ---------------------------------------------------------------- optional email open & link tracking

  async createEmailTracking(input: {
    open_token: string;
    activity_id: string;
    person_id: string;
    sender_id: string;
    subject: string;
    links: { token: string; target_url: string }[];
  }): Promise<void> {
    const id = ulid();
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO email_tracking (id, token, activity_id, person_id, sender_id, subject, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.open_token,
        input.activity_id,
        input.person_id,
        input.sender_id,
        input.subject.slice(0, 300),
        now,
      );
      for (const l of input.links) {
        this.sql.exec(
          `INSERT INTO email_tracking_links (id, tracking_id, token, target_url) VALUES (?, ?, ?, ?)`,
          ulid(),
          id,
          l.token,
          l.target_url.slice(0, 2000),
        );
      }
    });
  }

  async recordEmailOpen(token: string): Promise<{ recorded: boolean; first_open?: boolean; sender_id?: string; person_id?: string; subject?: string }> {
    const row = this.sql.exec(`SELECT * FROM email_tracking WHERE token = ?`, token).toArray()[0];
    if (!row) return { recorded: false };
    const now = Date.now();
    const firstOpen = Number(row.opens ?? 0) === 0;
    this.sql.exec(
      `UPDATE email_tracking SET opens = opens + 1, first_opened_at = coalesce(first_opened_at, ?), last_opened_at = ? WHERE id = ?`,
      now,
      now,
      row.id,
    );
    if (firstOpen && row.sender_id) {
      const wid = this.workspaceId();
      await this.createNotification({
        user_id: row.sender_id as string,
        type: "email_opened",
        title: `Email opened: ${String(row.subject || "(no subject)").slice(0, 100)}`,
        body: "A prospect just opened your email.",
        link: wid ? `/w/${wid}/people/${row.person_id}` : null,
      });
    }
    this.broadcast({ type: "change", object_type: "activities", id: row.activity_id as string, op: "update", actor_id: null });
    return { recorded: true, first_open: firstOpen, sender_id: row.sender_id as string, person_id: row.person_id as string, subject: row.subject as string };
  }

  async recordEmailClick(linkToken: string): Promise<{ target_url: string } | null> {
    const link = this.sql.exec(`SELECT * FROM email_tracking_links WHERE token = ?`, linkToken).toArray()[0];
    if (!link) return null;
    const parent = this.sql.exec(`SELECT * FROM email_tracking WHERE id = ?`, link.tracking_id).toArray()[0];
    const now = Date.now();
    const firstClick = parent ? Number(parent.clicks ?? 0) === 0 : false;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`UPDATE email_tracking_links SET clicks = clicks + 1, last_clicked_at = ? WHERE id = ?`, now, link.id);
      if (parent) {
        this.sql.exec(
          `UPDATE email_tracking SET clicks = clicks + 1, first_clicked_at = coalesce(first_clicked_at, ?), last_clicked_at = ? WHERE id = ?`,
          now,
          now,
          parent.id,
        );
      }
    });
    if (firstClick && parent?.sender_id) {
      const wid = this.workspaceId();
      await this.createNotification({
        user_id: parent.sender_id as string,
        type: "email_clicked",
        title: `Link clicked: ${String(parent.subject || "(no subject)").slice(0, 100)}`,
        body: `Clicked ${String(link.target_url).slice(0, 140)}`,
        link: wid ? `/w/${wid}/people/${parent.person_id}` : null,
      });
    }
    if (parent) {
      this.broadcast({ type: "change", object_type: "activities", id: parent.activity_id as string, op: "update", actor_id: null });
    }
    return { target_url: link.target_url as string };
  }
}

function nextRecurrenceTime(baseMs: number, recurrence: string): number {
  const d = new Date(baseMs);
  if (recurrence === "daily") d.setUTCDate(d.getUTCDate() + 1);
  else if (recurrence === "weekly") d.setUTCDate(d.getUTCDate() + 7);
  else if (recurrence === "biweekly") d.setUTCDate(d.getUTCDate() + 14);
  else if (recurrence === "monthly") d.setUTCMonth(d.getUTCMonth() + 1);
  return d.getTime();
}

// ------------------------------------------------------------------ helpers

function automationMatches(t: AutomationTrigger, e: Row): boolean {
  switch (t.type) {
    case "record_created":
      if (e.type !== "created" || e.object_type !== t.object_type) return false;
      return t.object_type !== "records" || !t.object_id || JSON.parse(e.data as string).object_id === t.object_id;
    case "stage_changed":
      return e.type === "stage_changed" && JSON.parse(e.data as string).to === t.stage_id;
    case "deal_won":
    case "deal_lost":
      return e.type === "stage_changed" && JSON.parse(e.data as string).to_kind === (t.type === "deal_won" ? "won" : "lost");
  }
}
