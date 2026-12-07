import { createHash } from "node:crypto";
import type { z } from "zod";
import type { sequenceInput, sequencePatch } from "../../shared/extras";
import { AppError } from "../lib/errors";
import { DAY, randomToken, ulid } from "../lib/util";
import { isOwnerOnly, type ViewerScope } from "./visibility";

type Row = Record<string, SqlStorageValue>;
type Values = Record<string, unknown>;

export interface SequenceStepPrep {
  enrollment_id: string;
  sequence_name: string;
  step_index: number;
  total_steps: number;
  step: { delay_days: number; subject: string; body: string };
  person: { id: string; first_name: string; last_name: string | null; email: string; company_name: string | null };
}

export interface SequenceDeps {
  sql: SqlStorage;
  transactionSync: (fn: () => void) => void;
  event: (type: string, objectType: string, objectId: string, actorId: string | null, data?: Values) => void;
  insertActivity: (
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
  ) => string;
}

const rows = (sql: SqlStorage, q: string, ...args: SqlStorageValue[]): Row[] => sql.exec(q, ...args).toArray();

/** Suppression-list key: a hash of the address, so opt-outs survive erasure without keeping the address. */
export const emailKey = (email: string) => createHash("sha256").update(email.trim().toLowerCase()).digest("hex");

export function isEmailSuppressed(sql: SqlStorage, email: string): boolean {
  return sql.exec(`SELECT 1 FROM email_suppressions WHERE email_hash = ?`, emailKey(email)).toArray().length > 0;
}

/** Why emails to this address are blocked ("unsubscribed" or "bounced"), or null. */
export function emailSuppressionReason(sql: SqlStorage, email: string): string | null {
  return (sql.exec(`SELECT reason FROM email_suppressions WHERE email_hash = ?`, emailKey(email)).toArray()[0]?.reason as string) ?? null;
}

/** The person's unsubscribe token for their current address (made on first use). */
function unsubscribeTokenSync(sql: SqlStorage, personId: string, email: string): string {
  const key = emailKey(email);
  const row = sql.exec(`SELECT token FROM unsubscribe_tokens WHERE person_id = ? AND email_hash = ?`, personId, key).toArray()[0];
  if (row) return row.token as string;
  const token = randomToken(16);
  sql.exec(`INSERT INTO unsubscribe_tokens (token, person_id, email_hash, created_at) VALUES (?, ?, ?, ?)`, token, personId, key, Date.now());
  return token;
}

/** Owner-only mode: an enrollment is visible to whoever can see its person. */
function assertEnrollmentVisible(sql: SqlStorage, row: Row, viewer?: ViewerScope): void {
  if (!isOwnerOnly(sql, viewer)) return;
  const person = sql.exec(`SELECT owner_id FROM people WHERE id = ?`, row.person_id).toArray()[0];
  if (person?.owner_id !== viewer!.userId) throw new AppError("not_found", "Enrollment not found");
}

export function listSequences(sql: SqlStorage): Values[] {
  return rows(
    sql,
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

export function createSequence(deps: SequenceDeps, input: z.infer<typeof sequenceInput>, actor: { id: string }): Values {
  const id = ulid();
  const now = Date.now();
  deps.sql.exec(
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
  deps.event("created", "sequences", id, actor.id, { name: input.name });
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

export function updateSequence(sql: SqlStorage, id: string, patch: z.infer<typeof sequencePatch>): Values {
  const cur = sql.exec(`SELECT * FROM sequences WHERE id = ?`, id).toArray()[0];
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
  sql.exec(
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

export function deleteSequence(sql: SqlStorage, id: string): void {
  const res = sql.exec(`DELETE FROM sequences WHERE id = ?`, id);
  if (res.rowsWritten === 0) throw new AppError("not_found", "Sequence not found");
}

export function listDueAutoEnrollments(sql: SqlStorage, now = Date.now(), limit = 50): Values[] {
  return rows(
    sql,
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
  )
    .filter((r) => !isEmailSuppressed(sql, r.email as string))
    .map((r) => ({
      enrollment_id: r.enrollment_id,
      created_by: r.created_by,
      weekdays_only: Boolean(r.weekdays_only),
      send_start_hour: Number(r.send_start_hour ?? 9),
      send_end_hour: Number(r.send_end_hour ?? 17),
      timezone: String(r.timezone ?? "UTC"),
    }));
}

export function enrollInSequence(deps: SequenceDeps, sequenceId: string, personId: string, actor: { id: string }): Values {
  const { sql } = deps;
  const seq = sql.exec(`SELECT * FROM sequences WHERE id = ?`, sequenceId).toArray()[0];
  if (!seq) throw new AppError("not_found", "Sequence not found");
  if (!seq.enabled) throw new AppError("validation", "This sequence is paused");
  const person = sql.exec(`SELECT id, email FROM people WHERE id = ? AND deleted_at IS NULL`, personId).toArray()[0];
  if (!person) throw new AppError("not_found", "Person not found");
  if (!person.email) throw new AppError("validation", "Add an email address to this person before enrolling in a sequence");
  if (isEmailSuppressed(sql, person.email as string)) throw new AppError("validation", "This person unsubscribed from sequence emails");
  const dup = sql.exec(`SELECT id FROM sequence_enrollments WHERE sequence_id = ? AND person_id = ? AND status = 'active'`, sequenceId, personId).toArray()[0];
  if (dup) throw new AppError("conflict", "This person is already active in that sequence");
  const steps = JSON.parse(seq.steps as string) as { delay_days: number }[];
  const now = Date.now();
  const id = ulid();
  const nextRun = steps.length ? now + (steps[0].delay_days ?? 0) * DAY : null;
  sql.exec(
    `INSERT INTO sequence_enrollments (id, sequence_id, person_id, current_step, next_run_at, status, created_by, created_at, updated_at) VALUES (?, ?, ?, 0, ?, 'active', ?, ?, ?)`,
    id,
    sequenceId,
    personId,
    nextRun,
    actor.id,
    now,
    now,
  );
  deps.event("sequence_enrolled", "people", personId, actor.id, { sequence_id: sequenceId, sequence_name: seq.name });
  return {
    id,
    sequence_id: sequenceId,
    sequence_name: seq.name,
    person_id: personId,
    current_step: 0,
    total_steps: steps.length,
    next_run_at: nextRun,
    status: "active",
    created_at: now,
  };
}

export function listPersonEnrollments(sql: SqlStorage, personId: string): Values[] {
  return rows(
    sql,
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

export function updateEnrollmentStatus(sql: SqlStorage, enrollmentId: string, status: "active" | "paused", viewer?: ViewerScope): Values {
  const row = sql.exec(`SELECT * FROM sequence_enrollments WHERE id = ?`, enrollmentId).toArray()[0];
  if (!row) throw new AppError("not_found", "Enrollment not found");
  assertEnrollmentVisible(sql, row, viewer);
  if (row.status === "completed") throw new AppError("conflict", "Completed enrollments cannot be resumed");
  const now = Date.now();
  sql.exec(`UPDATE sequence_enrollments SET status = ?, updated_at = ? WHERE id = ?`, status, now, enrollmentId);
  return { id: enrollmentId, status, updated_at: now };
}

export function readNextSequenceStep(sql: SqlStorage, enrollmentId: string): SequenceStepPrep {
  const row = sql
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

export function advanceEnrollmentStepSync(sql: SqlStorage, enrollmentId: string, expectedStep?: number): { current_step: number; status: string; next_run_at: number | null } {
  const row = sql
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
  sql.exec(
    `UPDATE sequence_enrollments SET current_step = ?, status = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
    nextIdx,
    status,
    nextRun,
    now,
    enrollmentId,
  );
  return { current_step: nextIdx, status, next_run_at: nextRun };
}

export function claimNextSequenceStep(
  deps: Pick<SequenceDeps, "sql" | "transactionSync">,
  enrollmentId: string,
  viewer?: ViewerScope,
): SequenceStepPrep & { advanced: { current_step: number; status: string; next_run_at: number | null }; unsubscribe_token: string } {
  const { sql } = deps;
  let out!: SequenceStepPrep & { advanced: { current_step: number; status: string; next_run_at: number | null }; unsubscribe_token: string };
  let error: unknown = null;
  deps.transactionSync(() => {
    try {
      if (viewer) {
        const row = sql.exec(`SELECT * FROM sequence_enrollments WHERE id = ?`, enrollmentId).toArray()[0];
        if (!row) throw new AppError("not_found", "Enrollment not found");
        assertEnrollmentVisible(sql, row, viewer);
      }
      const prep = readNextSequenceStep(sql, enrollmentId);
      if (isEmailSuppressed(sql, prep.person.email)) {
        sql.exec(`UPDATE sequence_enrollments SET status = 'paused', next_run_at = NULL, updated_at = ? WHERE id = ?`, Date.now(), enrollmentId);
        throw new AppError("conflict", "This person unsubscribed from sequence emails");
      }
      const advanced = advanceEnrollmentStepSync(sql, enrollmentId, prep.step_index);
      out = { ...prep, advanced, unsubscribe_token: unsubscribeTokenSync(sql, prep.person.id, prep.person.email) };
    } catch (err) {
      error = err;
    }
  });
  if (error) throw error;
  return out;
}

export function unsubscribeByToken(deps: Pick<SequenceDeps, "sql" | "transactionSync" | "insertActivity">, token: string): boolean {
  const { sql } = deps;
  const row = sql.exec(`SELECT person_id, email_hash FROM unsubscribe_tokens WHERE token = ?`, token).toArray()[0];
  if (!row) return false;
  deps.transactionSync(() => {
    const now = Date.now();
    sql.exec(`INSERT OR IGNORE INTO email_suppressions (email_hash, reason, created_at) VALUES (?, 'unsubscribed', ?)`, row.email_hash, now);
    sql.exec(
      `UPDATE sequence_enrollments SET status = 'paused', next_run_at = NULL, updated_at = ? WHERE person_id = ? AND status = 'active'`,
      now,
      row.person_id,
    );
    if (sql.exec(`SELECT 1 FROM people WHERE id = ? AND deleted_at IS NULL`, row.person_id).toArray().length) {
      deps.insertActivity({ type: "system", subject: "Unsubscribed from sequence emails", actor_id: null, metadata: {} }, [["people", row.person_id as string]]);
    }
  });
  return true;
}

export function suppressEmail(deps: Pick<SequenceDeps, "sql" | "transactionSync" | "insertActivity">, email: string, reason: "bounced" | "unsubscribed"): void {
  const { sql } = deps;
  const key = emailKey(email);
  deps.transactionSync(() => {
    const now = Date.now();
    sql.exec(`INSERT INTO email_suppressions (email_hash, reason, created_at) VALUES (?, ?, ?) ON CONFLICT(email_hash) DO UPDATE SET reason = excluded.reason`, key, reason, now);
    for (const p of sql.exec(`SELECT id, email FROM people WHERE email = ? AND deleted_at IS NULL`, email.trim().toLowerCase()).toArray()) {
      sql.exec(`UPDATE sequence_enrollments SET status = 'paused', next_run_at = NULL, updated_at = ? WHERE person_id = ? AND status = 'active'`, now, p.id);
      deps.insertActivity(
        {
          type: "system",
          subject: reason === "bounced" ? `Emails to ${p.email} are bouncing (or were reported as spam): sequences paused` : "Unsubscribed from sequence emails",
          actor_id: null,
          metadata: {},
        },
        [["people", p.id as string]],
      );
    }
  });
}

export function isPersonUnsubscribed(sql: SqlStorage, personId: string): boolean {
  const p = sql.exec(`SELECT email FROM people WHERE id = ?`, personId).toArray()[0];
  return Boolean(p?.email && isEmailSuppressed(sql, p.email as string));
}

export function deferEnrollments(sql: SqlStorage, ids: string[], until: number): void {
  for (const id of ids) sql.exec(`UPDATE sequence_enrollments SET next_run_at = ? WHERE id = ? AND status = 'active'`, until, id);
}

export function releaseSequenceStep(sql: SqlStorage, enrollmentId: string, stepIndex: number, retryAt = Date.now() + 60 * 60 * 1000): void {
  sql.exec(
    `UPDATE sequence_enrollments SET current_step = ?, status = 'active', next_run_at = ?, updated_at = ? WHERE id = ? AND current_step = ?`,
    stepIndex,
    retryAt,
    Date.now(),
    enrollmentId,
    stepIndex + 1,
  );
}
