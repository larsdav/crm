import type { z } from "zod";
import { isValidSlot } from "../../shared/booking";
import type { bookingLinkInput, bookingLinkPatch, publicBookingSubmitInput } from "../../shared/extras";
import type { ChangeEvent, ObjectType } from "../../shared/schema";
import { AppError } from "../lib/errors";
import { DAY, randomToken, sha256, ulid } from "../lib/util";
import { splitName } from "./filters";

type Row = Record<string, SqlStorageValue>;
type Values = Record<string, unknown>;

export const MAX_BOOKINGS_PER_LINK_PER_DAY = 40;

export const FREEMAIL = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "gmx.com",
  "yandex.com",
  "mail.com",
  "fastmail.com",
  "hey.com",
  "zoho.com",
]);

export interface BookingDeps {
  sql: SqlStorage;
  transactionSync: (fn: () => void) => void;
  index: (type: ObjectType, id: string) => void;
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
  workspaceId: () => string | null;
  createNotification: (input: { user_id: string; type: string; title: string; body?: string; link?: string | null }) => Promise<unknown>;
  broadcast: (event: ChangeEvent) => void;
}

const rows = (sql: SqlStorage, q: string, ...args: SqlStorageValue[]): Row[] => sql.exec(q, ...args).toArray();

export function listBookingLinks(sql: SqlStorage): Values[] {
  return rows(sql, `SELECT * FROM booking_links ORDER BY created_at DESC`).map((r) => ({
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

export async function createBookingLink(sql: SqlStorage, userId: string, input: z.infer<typeof bookingLinkInput>): Promise<{ link: Values; token: string }> {
  const id = ulid();
  const token = randomToken(24);
  const hash = await sha256(token);
  const preview = token.slice(0, 6);
  const name = (input.name?.trim() || input.title).slice(0, 100);
  const now = Date.now();
  sql.exec(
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

export function updateBookingLink(sql: SqlStorage, id: string, patch: z.infer<typeof bookingLinkPatch>): Values {
  const cur = sql.exec(`SELECT * FROM booking_links WHERE id = ?`, id).toArray()[0];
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
  sql.exec(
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

export function deleteBookingLink(sql: SqlStorage, id: string): void {
  const res = sql.exec(`DELETE FROM booking_links WHERE id = ?`, id);
  if (res.rowsWritten === 0) throw new AppError("not_found", "Booking link not found");
}

export function getPublicBookingLink(sql: SqlStorage, tokenHash: string, now = Date.now()): { link: Values; busy: { start_at: number; end_at: number }[] } | null {
  const row = sql.exec(`SELECT * FROM booking_links WHERE token_hash = ? AND enabled = 1`, tokenHash).toArray()[0];
  if (!row) return null;
  const busy = rows(
    sql,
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

export async function submitBooking(
  deps: BookingDeps,
  tokenHash: string,
  input: z.infer<typeof publicBookingSubmitInput>,
): Promise<{ booking: Values; link: Values; person_id: string; deal_id: string | null; host_user_id: string }> {
  const { sql } = deps;
  const row = sql.exec(`SELECT * FROM booking_links WHERE token_hash = ? AND enabled = 1`, tokenHash).toArray()[0];
  if (!row) throw new AppError("not_found", "Booking link not found");

  const now = Date.now();
  const durationMs = Number(row.duration_min) * 60_000;
  const startAt = input.start_at;
  const endAt = startAt + durationMs;
  if (startAt < now - 60_000 || startAt > now + 31 * DAY) {
    throw new AppError("validation", "Choose an upcoming time slot within the next 30 days");
  }
  const rules = {
    days_of_week: JSON.parse(String(row.days_of_week ?? "[1,2,3,4,5]")) as number[],
    start_hour: Number(row.start_hour),
    end_hour: Number(row.end_hour),
    duration_min: Number(row.duration_min),
    timezone: String(row.timezone || "UTC"),
  };
  if (!isValidSlot(rules, startAt)) throw new AppError("validation", "That time isn't one of this link's available slots. Please pick another.");
  const today = Number(sql.exec(`SELECT count(*) AS n FROM bookings WHERE link_id = ? AND created_at > ?`, row.id, now - DAY).one().n);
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

  deps.transactionSync(() => {
    const conflict = sql
      .exec(`SELECT id FROM bookings WHERE host_user_id = ? AND start_at < ? AND end_at > ? LIMIT 1`, hostUserId, endAt, startAt)
      .toArray()[0];
    if (conflict) throw new AppError("conflict", "That time slot was just booked. Please pick another time.");

    const domain = !FREEMAIL.has(email.split("@")[1] ?? "") ? email.split("@")[1] : null;
    if (domain) {
      const co = sql.exec(`SELECT id FROM companies WHERE domain = ? AND deleted_at IS NULL`, domain).toArray()[0];
      if (co) companyId = co.id as string;
    }
    if (!companyId && companyName) {
      const co = sql.exec(`SELECT id FROM companies WHERE lower(name) = lower(?) AND deleted_at IS NULL`, companyName).toArray()[0];
      if (co) companyId = co.id as string;
    }
    if (!companyId && (companyName || domain)) {
      companyId = ulid();
      const coName = companyName || domain!;
      sql.exec(
        `INSERT INTO companies (id, name, domain, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
        companyId,
        coName,
        domain,
        hostUserId,
        now,
        now,
      );
      deps.index("companies", companyId);
      deps.event("created", "companies", companyId, null, { name: coName, source: "booking" });
    }

    const existingPerson = sql.exec(`SELECT id, company_id FROM people WHERE email = ? AND deleted_at IS NULL`, email).toArray()[0];
    if (existingPerson) {
      personId = existingPerson.id as string;
      if (!companyId && existingPerson.company_id) companyId = existingPerson.company_id as string;
    } else {
      personId = ulid();
      sql.exec(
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
      deps.index("people", personId);
      deps.event("created", "people", personId, null, { first_name: firstName, email, source: "booking" });
    }

    if (row.create_deal) {
      const pipelineId = sql.exec(`SELECT id FROM pipelines ORDER BY position LIMIT 1`).toArray()[0]?.id as string | undefined;
      const stageId = pipelineId
        ? (sql.exec(`SELECT id FROM stages WHERE pipeline_id = ? ORDER BY position LIMIT 1`, pipelineId).toArray()[0]?.id as string | undefined)
        : undefined;
      if (pipelineId && stageId) {
        dealId = ulid();
        const dealName = `${companyName ?? guestName} — ${row.title}`.slice(0, 200);
        sql.exec(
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
        deps.index("deals", dealId);
        deps.event("created", "deals", dealId, null, { name: dealName, source: "booking" });
      }
    }

    sql.exec(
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
    sql.exec(`UPDATE booking_links SET bookings_count = bookings_count + 1, updated_at = ? WHERE id = ?`, now, row.id);

    const links: [string, string][] = [["people", personId]];
    if (companyId) links.push(["companies", companyId]);
    if (dealId) links.push(["deals", dealId]);
    const bodyParts = [
      `Meeting booked via "${row.title}" (${row.duration_min} min · ${row.location})`,
      `When: ${new Date(startAt).toUTCString()}`,
      `Guest: ${guestName} <${email}>`,
      input.notes ? `Notes: ${input.notes}` : "",
    ].filter(Boolean);
    deps.insertActivity(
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

  const wid = deps.workspaceId();
  await deps.createNotification({
    user_id: hostUserId,
    type: "booking_created",
    title: `New meeting: ${guestName}`,
    body: `${row.title} on ${new Date(startAt).toUTCString()}`,
    link: wid ? `/w/${wid}/people/${personId}` : null,
  });
  deps.broadcast({ type: "change", object_type: "people", id: personId, op: "create", actor_id: null });
  if (dealId) deps.broadcast({ type: "change", object_type: "deals", id: dealId, op: "create", actor_id: null });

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
