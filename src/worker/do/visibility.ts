import type { ObjectType } from "../../shared/schema";
import { AppError } from "../lib/errors";

export interface ViewerScope {
  userId: string;
  isAdmin: boolean;
}

type Row = Record<string, SqlStorageValue>;

const RECORD_TABLES = new Set<ObjectType>(["people", "companies", "deals", "tasks", "records"]);

export function getVisibilityMode(sql: SqlStorage): "workspace" | "owner_only" {
  const v = sql.exec(`SELECT value FROM meta WHERE key = 'visibility_mode'`).toArray()[0]?.value;
  return v === "owner_only" ? "owner_only" : "workspace";
}

export function isOwnerOnly(sql: SqlStorage, viewer?: ViewerScope): boolean {
  return Boolean(viewer && !viewer.isAdmin && getVisibilityMode(sql) === "owner_only");
}

export function assertVisibleTo(sql: SqlStorage, type: ObjectType, row: Row, viewer?: ViewerScope): void {
  if (!isOwnerOnly(sql, viewer)) return;
  const owner = type === "tasks" ? row.assignee_id : row.owner_id;
  if (owner !== viewer!.userId) {
    throw new AppError("forbidden", "You only have access to records assigned to you.");
  }
}

export function assertRecordVisibleTo(
  sql: SqlStorage,
  type: ObjectType,
  id: string,
  viewer?: ViewerScope,
  opts?: { allowDeleted?: boolean },
): Row {
  if (!RECORD_TABLES.has(type)) throw new AppError("not_found", "Record not found");
  const deletedClause = opts?.allowDeleted ? "" : " AND deleted_at IS NULL";
  const row = sql.exec(`SELECT * FROM ${type} WHERE id = ?${deletedClause}`, id).toArray()[0];
  if (!row) throw new AppError("not_found", "Record not found");
  assertVisibleTo(sql, type, row, viewer);
  return row;
}

export function assertActivityVisibleTo(sql: SqlStorage, activityId: string, viewer?: ViewerScope): Row {
  const current = sql.exec(`SELECT * FROM activities WHERE id = ? AND deleted_at IS NULL`, activityId).toArray()[0];
  if (!current) throw new AppError("not_found", "Activity not found");
  if (!isOwnerOnly(sql, viewer)) return current;
  if (current.actor_id === viewer!.userId) return current;
  const links = sql.exec(`SELECT object_type, object_id FROM activity_links WHERE activity_id = ?`, activityId).toArray();
  for (const l of links) {
    const ot = l.object_type as ObjectType;
    if (!RECORD_TABLES.has(ot)) continue;
    const col = ot === "tasks" ? "assignee_id" : "owner_id";
    const owned = sql
      .exec(`SELECT 1 FROM ${ot} WHERE id = ? AND ${col} = ? AND deleted_at IS NULL`, l.object_id, viewer!.userId)
      .toArray()[0];
    if (owned) return current;
  }
  throw new AppError("forbidden", "You only have access to records assigned to you.");
}
