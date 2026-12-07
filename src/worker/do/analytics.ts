import type { z } from "zod";
import type { reportScheduleInput, reportSchedulePatch } from "../../shared/extras";
import type { ChangeEvent } from "../../shared/schema";
import { AppError } from "../lib/errors";
import { DAY, ulid } from "../lib/util";
import { isOwnerOnly, type ViewerScope } from "./visibility";

type Row = Record<string, SqlStorageValue>;
type Values = Record<string, unknown>;

export interface TrackingDeps {
  sql: SqlStorage;
  transactionSync: (fn: () => void) => void;
  workspaceId: () => string | null;
  createNotification: (input: { user_id: string; type: string; title: string; body?: string; link?: string | null }) => Promise<unknown>;
  broadcast: (event: ChangeEvent) => void;
}

const rows = (sql: SqlStorage, q: string, ...args: SqlStorageValue[]): Row[] => sql.exec(q, ...args).toArray();

// ---------------------------------------------------------------- team leaderboard

export function teamLeaderboard(sql: SqlStorage, opts: { days?: number; currency?: string; pipeline_id?: string }, now = Date.now()): Values {
  const days = Math.min(Math.max(opts.days ?? 30, 1), 365);
  const since = now - days * DAY;
  const currency =
    opts.currency ??
    (sql.exec(`SELECT currency FROM deals WHERE deleted_at IS NULL GROUP BY currency ORDER BY count(*) DESC LIMIT 1`).toArray()[0]?.currency as string | undefined) ??
    "USD";
  const pipeSql = opts.pipeline_id ? "AND d.pipeline_id = ?" : "";
  const pipeArg = opts.pipeline_id ? [opts.pipeline_id] : [];

  const closed = rows(
    sql,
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
  const open = rows(
    sql,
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
  const activities = rows(
    sql,
    `SELECT actor_id AS owner_id, count(*) AS activities_count
     FROM activities WHERE deleted_at IS NULL AND type <> 'system' AND actor_id IS NOT NULL AND occurred_at >= ?
     GROUP BY actor_id`,
    since,
  );
  const tasksDone = rows(
    sql,
    `SELECT assignee_id AS owner_id, count(*) AS tasks_completed
     FROM tasks WHERE deleted_at IS NULL AND assignee_id IS NOT NULL AND done_at >= ?
     GROUP BY assignee_id`,
    since,
  );

  const d = new Date(now);
  const monthPeriod = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  const quarterPeriod = `${d.getUTCFullYear()}-Q${Math.floor(d.getUTCMonth() / 3) + 1}`;
  const goals = rows(
    sql,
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

// ---------------------------------------------------------------- scheduled report emails

export function listReportSchedules(sql: SqlStorage, viewer?: ViewerScope): Values[] {
  const ownerOnly = isOwnerOnly(sql, viewer);
  const result = ownerOnly
    ? rows(
        sql,
        `SELECT rs.*, r.name AS report_name, r.spec AS report_spec
         FROM report_schedules rs JOIN reports r ON r.id = rs.report_id
         WHERE rs.created_by = ?
         ORDER BY rs.created_at DESC`,
        viewer!.userId,
      )
    : rows(
        sql,
        `SELECT rs.*, r.name AS report_name, r.spec AS report_spec
         FROM report_schedules rs JOIN reports r ON r.id = rs.report_id
         ORDER BY rs.created_at DESC`,
      );
  return result.map((r) => ({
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

export function createReportSchedule(sql: SqlStorage, input: z.infer<typeof reportScheduleInput>, actor: { id: string }): Values {
  const rep = sql.exec(`SELECT id, name, spec FROM reports WHERE id = ?`, input.report_id).toArray()[0];
  if (!rep) throw new AppError("not_found", "Saved report not found");
  const id = ulid();
  const now = Date.now();
  sql.exec(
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

export function updateReportSchedule(sql: SqlStorage, id: string, patch: z.infer<typeof reportSchedulePatch>): Values {
  const cur = sql.exec(`SELECT * FROM report_schedules WHERE id = ?`, id).toArray()[0];
  if (!cur) throw new AppError("not_found", "Report schedule not found");
  const now = Date.now();
  const name = patch.name ?? (cur.name as string);
  const recipients = patch.recipients ? JSON.stringify(patch.recipients) : (cur.recipients as string);
  const cadence = patch.cadence ?? (cur.cadence as string);
  const day_of_week = patch.day_of_week ?? (cur.day_of_week as number);
  const hour_utc = patch.hour_utc ?? (cur.hour_utc as number);
  const timezone = patch.timezone ?? (cur.timezone as string);
  const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (cur.enabled as number);
  sql.exec(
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

export function deleteReportSchedule(sql: SqlStorage, id: string): void {
  const res = sql.exec(`DELETE FROM report_schedules WHERE id = ?`, id);
  if (res.rowsWritten === 0) throw new AppError("not_found", "Report schedule not found");
}

export function markReportScheduleSent(sql: SqlStorage, id: string, now = Date.now()): void {
  sql.exec(`UPDATE report_schedules SET last_sent_at = ?, updated_at = ? WHERE id = ?`, now, now, id);
}

// ---------------------------------------------------------------- optional email open & link tracking

export function createEmailTracking(
  deps: Pick<TrackingDeps, "sql" | "transactionSync">,
  input: {
    open_token: string;
    activity_id: string;
    person_id: string;
    sender_id: string;
    subject: string;
    links: { token: string; target_url: string }[];
  },
): void {
  const { sql } = deps;
  const id = ulid();
  const now = Date.now();
  deps.transactionSync(() => {
    sql.exec(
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
      sql.exec(
        `INSERT INTO email_tracking_links (id, tracking_id, token, target_url) VALUES (?, ?, ?, ?)`,
        ulid(),
        id,
        l.token,
        l.target_url.slice(0, 2000),
      );
    }
  });
}

export async function recordEmailOpen(
  deps: TrackingDeps,
  token: string,
): Promise<{ recorded: boolean; first_open?: boolean; sender_id?: string; person_id?: string; subject?: string }> {
  const { sql } = deps;
  const row = sql.exec(`SELECT * FROM email_tracking WHERE token = ?`, token).toArray()[0];
  if (!row) return { recorded: false };
  const now = Date.now();
  const firstOpen = Number(row.opens ?? 0) === 0;
  sql.exec(
    `UPDATE email_tracking SET opens = opens + 1, first_opened_at = coalesce(first_opened_at, ?), last_opened_at = ? WHERE id = ?`,
    now,
    now,
    row.id,
  );
  if (firstOpen && row.sender_id) {
    const wid = deps.workspaceId();
    await deps.createNotification({
      user_id: row.sender_id as string,
      type: "email_opened",
      title: `Email opened: ${String(row.subject || "(no subject)").slice(0, 100)}`,
      body: "A prospect just opened your email.",
      link: wid ? `/w/${wid}/people/${row.person_id}` : null,
    });
  }
  deps.broadcast({ type: "change", object_type: "activities", id: row.activity_id as string, op: "update", actor_id: null });
  return { recorded: true, first_open: firstOpen, sender_id: row.sender_id as string, person_id: row.person_id as string, subject: row.subject as string };
}

export async function recordEmailClick(deps: TrackingDeps, linkToken: string): Promise<{ target_url: string } | null> {
  const { sql } = deps;
  const link = sql.exec(`SELECT * FROM email_tracking_links WHERE token = ?`, linkToken).toArray()[0];
  if (!link) return null;
  const parent = sql.exec(`SELECT * FROM email_tracking WHERE id = ?`, link.tracking_id).toArray()[0];
  const now = Date.now();
  const firstClick = parent ? Number(parent.clicks ?? 0) === 0 : false;
  deps.transactionSync(() => {
    sql.exec(`UPDATE email_tracking_links SET clicks = clicks + 1, last_clicked_at = ? WHERE id = ?`, now, link.id);
    if (parent) {
      sql.exec(
        `UPDATE email_tracking SET clicks = clicks + 1, first_clicked_at = coalesce(first_clicked_at, ?), last_clicked_at = ? WHERE id = ?`,
        now,
        now,
        parent.id,
      );
    }
  });
  if (firstClick && parent?.sender_id) {
    const wid = deps.workspaceId();
    await deps.createNotification({
      user_id: parent.sender_id as string,
      type: "email_clicked",
      title: `Link clicked: ${String(parent.subject || "(no subject)").slice(0, 100)}`,
      body: `Clicked ${String(link.target_url).slice(0, 140)}`,
      link: wid ? `/w/${wid}/people/${parent.person_id}` : null,
    });
  }
  if (parent) {
    deps.broadcast({ type: "change", object_type: "activities", id: parent.activity_id as string, op: "update", actor_id: null });
  }
  return { target_url: link.target_url as string };
}
