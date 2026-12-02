import type { ObjectType } from "../../shared/schema";
import { AppError } from "../lib/errors";
import { DAY } from "../lib/util";
import { isOwnerOnly, type ViewerScope } from "./visibility";

export const TRASH_RETENTION_DAYS = 30;

export interface TrashItem {
  type: ObjectType;
  id: string;
  title: string;
  subtitle: string | null;
  deleted_at: number;
}

export interface TrashPurgeResult {
  deleted: number;
  r2_keys: string[];
  activity_ids: string[];
}

const ALL_TYPES: readonly ObjectType[] = ["people", "companies", "deals", "tasks", "records"];

export function listDeletedRecords(sql: SqlStorage, viewer?: ViewerScope, limit = 100): TrashItem[] {
  const ownerOnly = isOwnerOnly(sql, viewer);
  const ownerFilter = ownerOnly ? "AND owner_id = ?" : "";
  const taskOwnerFilter = ownerOnly ? "AND assignee_id = ?" : "";
  const ownerArgs: SqlStorageValue[] = ownerOnly ? [viewer!.userId] : [];
  const perTable = Math.min(limit, 100);
  const items: TrashItem[] = [];

  for (const r of sql
    .exec(
      `SELECT id, first_name, last_name, email, deleted_at FROM people WHERE deleted_at IS NOT NULL ${ownerFilter} ORDER BY deleted_at DESC LIMIT ?`,
      ...ownerArgs,
      perTable,
    )
    .toArray()) {
    const name = [r.first_name, r.last_name].filter(Boolean).join(" ").trim() || "Unnamed person";
    items.push({ type: "people", id: r.id as string, title: name, subtitle: (r.email as string | null) ?? null, deleted_at: Number(r.deleted_at) });
  }
  for (const r of sql
    .exec(
      `SELECT id, name, domain, deleted_at FROM companies WHERE deleted_at IS NOT NULL ${ownerFilter} ORDER BY deleted_at DESC LIMIT ?`,
      ...ownerArgs,
      perTable,
    )
    .toArray()) {
    items.push({ type: "companies", id: r.id as string, title: String(r.name), subtitle: (r.domain as string | null) ?? null, deleted_at: Number(r.deleted_at) });
  }
  for (const r of sql
    .exec(
      `SELECT d.id, d.name, s.name AS stage_name, d.deleted_at FROM deals d LEFT JOIN stages s ON s.id = d.stage_id WHERE d.deleted_at IS NOT NULL ${ownerOnly ? "AND d.owner_id = ?" : ""} ORDER BY d.deleted_at DESC LIMIT ?`,
      ...ownerArgs,
      perTable,
    )
    .toArray()) {
    items.push({ type: "deals", id: r.id as string, title: String(r.name), subtitle: (r.stage_name as string | null) ?? null, deleted_at: Number(r.deleted_at) });
  }
  for (const r of sql
    .exec(
      // Tasks that went to the trash with their record are listed (and restored) with it, not on their own.
      `SELECT t.id, t.title, t.notes, t.deleted_at FROM tasks t WHERE t.deleted_at IS NOT NULL ${taskOwnerFilter.replace(/\bassignee_id\b/g, "t.assignee_id")}
         AND NOT (t.related_type IN ('people', 'companies', 'deals', 'records') AND coalesce(
           (SELECT deleted_at FROM people WHERE t.related_type = 'people' AND id = t.related_id),
           (SELECT deleted_at FROM companies WHERE t.related_type = 'companies' AND id = t.related_id),
           (SELECT deleted_at FROM deals WHERE t.related_type = 'deals' AND id = t.related_id),
           (SELECT deleted_at FROM records WHERE t.related_type = 'records' AND id = t.related_id)
         ) IS t.deleted_at)
       ORDER BY t.deleted_at DESC LIMIT ?`,
      ...ownerArgs,
      perTable,
    )
    .toArray()) {
    items.push({ type: "tasks", id: r.id as string, title: String(r.title), subtitle: (r.notes as string | null) ?? null, deleted_at: Number(r.deleted_at) });
  }
  for (const r of sql
    .exec(
      `SELECT r.id, r.name, o.singular AS object_singular, r.deleted_at FROM records r JOIN object_defs o ON o.id = r.object_id WHERE r.deleted_at IS NOT NULL AND o.deleted_at IS NULL ${ownerOnly ? "AND r.owner_id = ?" : ""} ORDER BY r.deleted_at DESC LIMIT ?`,
      ...ownerArgs,
      perTable,
    )
    .toArray()) {
    items.push({
      type: "records",
      id: r.id as string,
      title: String(r.name),
      subtitle: (r.object_singular as string | null) ?? null,
      deleted_at: Number(r.deleted_at),
    });
  }

  items.sort((a, b) => b.deleted_at - a.deleted_at);
  return items.slice(0, limit);
}

/**
 * Hard-delete a soft-deleted record and any orphaned attachments/activities/links.
 * Caller runs this inside a transaction and handles FTS unindexing + R2/Vectorize purge.
 */
export function purgeOneDeletedRecord(
  sql: SqlStorage,
  type: ObjectType,
  id: string,
  unindex: (objectType: string, objectId: string) => void,
): { r2_keys: string[]; activity_ids: string[] } {
  const row = sql.exec(`SELECT id, deleted_at FROM ${type} WHERE id = ?`, id).toArray()[0];
  if (!row || row.deleted_at == null) throw new AppError("not_found", "Trashed record not found");

  const r2_keys: string[] = [];
  const activity_ids: string[] = [];

  if (type !== "tasks") {
    for (const att of sql.exec(`SELECT r2_key FROM attachments WHERE object_type = ? AND object_id = ?`, type, id).toArray()) {
      if (att.r2_key) r2_keys.push(att.r2_key as string);
    }
    sql.exec(`DELETE FROM attachments WHERE object_type = ? AND object_id = ?`, type, id);

    // Clean up activities linked only to this record; otherwise just unlink this record.
    const linked = sql.exec(`SELECT activity_id FROM activity_links WHERE object_type = ? AND object_id = ?`, type, id).toArray();
    for (const l of linked) {
      const aid = l.activity_id as string;
      const remaining = Number(
        sql.exec(`SELECT count(*) AS n FROM activity_links WHERE activity_id = ? AND NOT (object_type = ? AND object_id = ?)`, aid, type, id).one().n,
      );
      if (remaining === 0) {
        const act = sql.exec(`SELECT metadata FROM activities WHERE id = ?`, aid).toArray()[0];
        if (act?.metadata) {
          try {
            const meta = JSON.parse(act.metadata as string) as { raw_key?: string };
            if (meta.raw_key) r2_keys.push(meta.raw_key);
          } catch {
            // ignore malformed metadata
          }
        }
        activity_ids.push(aid);
        sql.exec(`DELETE FROM activity_links WHERE activity_id = ?`, aid);
        sql.exec(`DELETE FROM suggestions WHERE activity_id = ?`, aid);
        sql.exec(`DELETE FROM activities WHERE id = ?`, aid);
        unindex("activities", aid);
      } else {
        sql.exec(`DELETE FROM activity_links WHERE activity_id = ? AND object_type = ? AND object_id = ?`, aid, type, id);
      }
    }
    sql.exec(`UPDATE tasks SET related_type = NULL, related_id = NULL WHERE related_type = ? AND related_id = ?`, type, id);
  }

  if (type === "people" || type === "companies" || type === "deals") {
    sql.exec(`DELETE FROM record_tags WHERE object_type = ? AND object_id = ?`, type, id);
  }
  if (type === "people") {
    sql.exec(`UPDATE deals SET person_id = NULL WHERE person_id = ?`, id);
    sql.exec(`DELETE FROM deal_people WHERE person_id = ?`, id);
    sql.exec(`UPDATE records SET person_id = NULL WHERE person_id = ?`, id);
    sql.exec(`DELETE FROM sequence_enrollments WHERE person_id = ?`, id);
    sql.exec(`DELETE FROM reply_tokens WHERE person_id = ?`, id);
    sql.exec(`DELETE FROM unsubscribe_tokens WHERE person_id = ?`, id);
  } else if (type === "companies") {
    sql.exec(`UPDATE people SET company_id = NULL WHERE company_id = ?`, id);
    sql.exec(`UPDATE deals SET company_id = NULL WHERE company_id = ?`, id);
    sql.exec(`UPDATE records SET company_id = NULL WHERE company_id = ?`, id);
  } else if (type === "deals") {
    sql.exec(`DELETE FROM deal_people WHERE deal_id = ?`, id);
    sql.exec(`DELETE FROM deal_checklist_progress WHERE deal_id = ?`, id);
    sql.exec(`UPDATE records SET deal_id = NULL WHERE deal_id = ?`, id);
    for (const q of sql.exec(`SELECT pdf_key FROM quotes WHERE deal_id = ? AND pdf_key IS NOT NULL`, id).toArray()) {
      if (q.pdf_key) r2_keys.push(q.pdf_key as string);
    }
    sql.exec(`DELETE FROM quote_lines WHERE quote_id IN (SELECT id FROM quotes WHERE deal_id = ?)`, id);
    sql.exec(`DELETE FROM quotes WHERE deal_id = ?`, id);
  }

  sql.exec(`DELETE FROM ${type} WHERE id = ?`, id);
  unindex(type, id);
  return { r2_keys, activity_ids };
}

/** Hard-delete all trashed records older than `cutoffMs` (or all trashed records if `cutoffMs` is null). */
export function purgeTrashRecords(
  sql: SqlStorage,
  cutoffMs: number | null,
  unindex: (objectType: string, objectId: string) => void,
  /** At most this many rows per call, so each call fits in one short transaction; call again until `more` is false. */
  limit = 500,
): TrashPurgeResult & { more: boolean } {
  const r2_keys: string[] = [];
  const activity_ids: string[] = [];
  let deleted = 0;
  let budget = limit;
  const cutoff = cutoffMs ?? Number.MAX_SAFE_INTEGER;

  for (const type of ALL_TYPES) {
    if (budget <= 0) break;
    const rows = sql.exec(`SELECT id FROM ${type} WHERE deleted_at IS NOT NULL AND deleted_at < ? LIMIT ?`, cutoff, budget).toArray();
    budget -= rows.length;
    for (const r of rows) {
      const res = purgeOneDeletedRecord(sql, type, r.id as string, unindex);
      r2_keys.push(...res.r2_keys);
      activity_ids.push(...res.activity_ids);
      deleted++;
    }
  }

  // Also purge soft-deleted activities past retention (or all on Empty Trash).
  const delActs = budget > 0 ? sql.exec(`SELECT id, metadata FROM activities WHERE deleted_at IS NOT NULL AND deleted_at < ? LIMIT ?`, cutoff, budget).toArray() : [];
  budget -= delActs.length;
  for (const a of delActs) {
    const aid = a.id as string;
    if (a.metadata) {
      try {
        const meta = JSON.parse(a.metadata as string) as { raw_key?: string };
        if (meta.raw_key) r2_keys.push(meta.raw_key);
      } catch {
        // ignore
      }
    }
    activity_ids.push(aid);
    sql.exec(`DELETE FROM activity_links WHERE activity_id = ?`, aid);
    sql.exec(`DELETE FROM suggestions WHERE activity_id = ?`, aid);
    sql.exec(`DELETE FROM activities WHERE id = ?`, aid);
    unindex("activities", aid);
  }

  return { deleted, r2_keys, activity_ids, more: budget <= 0 };
}

export function trashRetentionCutoff(now: number): number {
  return now - TRASH_RETENTION_DAYS * DAY;
}
