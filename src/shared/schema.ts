/**
 * Shared validation schemas and types used by both the Worker and the web app.
 * Every request body crossing the API boundary is validated with these.
 */
import { z } from "zod";

export const OBJECT_TYPES = ["people", "companies", "deals", "tasks", "records"] as const;
export type ObjectType = (typeof OBJECT_TYPES)[number];
export const objectTypeSchema = z.enum(OBJECT_TYPES);

export const ROLES = ["owner", "admin", "member", "viewer"] as const;
export type Role = (typeof ROLES)[number];

const id = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, "Invalid id");
const optionalId = id.nullable().optional();
const trimmed = (max: number) => z.string().trim().max(max);
const optionalText = (max: number) =>
  trimmed(max)
    .nullable()
    .optional()
    .transform((v) => (v === "" ? null : v));
const email = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email().max(254));
const optionalEmail = z
  .union([email, z.literal(""), z.null()])
  .optional()
  .transform((v) => (v === "" ? null : v));
const url = z
  .union([z.url({ protocol: /^https?$/ }).max(2048), z.literal(""), z.null()])
  .optional()
  .transform((v) => (v === "" ? null : v));
const isoDate = z
  .union([z.iso.date(), z.literal(""), z.null()])
  .optional()
  .transform((v) => (v === "" ? null : v));

/** Custom field values: keyed by field key, validated against field defs in the DO. */
export const customValuesSchema = z
  .record(z.string().max(64), z.union([z.string().max(5000), z.number(), z.boolean(), z.null()]))
  .optional();

export const personInput = z.object({
  first_name: trimmed(120).min(1, "First name is required"),
  last_name: optionalText(120),
  email: optionalEmail,
  phone: optionalText(50),
  title: optionalText(200),
  company_id: optionalId,
  owner_id: optionalId,
  linkedin_url: url,
  custom: customValuesSchema,
});

export const companyInput = z.object({
  name: trimmed(200).min(1, "Name is required"),
  domain: z
    .string()
    .trim()
    .toLowerCase()
    .max(253)
    .regex(/^([a-z0-9-]+\.)+[a-z]{2,}$/, "Enter a domain like example.com")
    .nullable()
    .optional()
    .or(z.literal("").transform(() => null)),
  industry: optionalText(120),
  size: optionalText(40),
  description: optionalText(5000),
  phone: optionalText(50),
  street: optionalText(200),
  city: optionalText(100),
  state: optionalText(50),
  postal_code: optionalText(20),
  owner_id: optionalId,
  custom: customValuesSchema,
});

export const dealInput = z.object({
  name: trimmed(200).min(1, "Name is required"),
  pipeline_id: id.optional(),
  stage_id: id.optional(),
  amount_minor: z.number().int().min(0).max(1e15).nullable().optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  close_date: isoDate,
  company_id: optionalId,
  person_id: optionalId,
  owner_id: optionalId,
  lost_reason: optionalText(500),
  custom: customValuesSchema,
});

import { TASK_RECURRENCES } from "./task-recurrence";

/** List orders the API supports (each backed by an index). Column headers toggle between pairs of these. */
export const LIST_SORTS = [
  "updated_desc",
  "created_desc",
  "name_asc",
  "name_desc",
  "activity_desc",
  "activity_asc",
  "amount_desc",
  "amount_asc",
  "close_date_asc",
  "close_date_desc",
  "due_asc",
] as const;
export type ListSort = (typeof LIST_SORTS)[number];
export { TASK_RECURRENCES, type TaskRecurrence } from "./task-recurrence";

export const taskInput = z.object({
  title: trimmed(300).min(1, "Title is required"),
  notes: optionalText(5000),
  due_at: z.number().int().nullable().optional(),
  done: z.boolean().optional(),
  recurrence: z.enum(TASK_RECURRENCES).nullable().optional(),
  assignee_id: optionalId,
  related_type: z.enum(["people", "companies", "deals", "records"]).nullable().optional(),
  related_id: optionalId,
});

/** A record of a custom object type ("Projects", "Contracts", …). */
export const recordInput = z.object({
  object_id: id,
  name: trimmed(200).min(1, "Name is required"),
  company_id: optionalId,
  person_id: optionalId,
  deal_id: optionalId,
  owner_id: optionalId,
  custom: customValuesSchema,
});

export const inputSchemas = {
  people: personInput,
  companies: companyInput,
  deals: dealInput,
  tasks: taskInput,
  records: recordInput,
} as const;

/** Workspace-defined object type. Links say which core records its records can point at. */
export const objectDefInput = z.object({
  singular: trimmed(40).min(1, "Name is required"),
  plural: trimmed(40).min(1, "Plural name is required"),
  icon: z.string().trim().max(8).optional().default("▣"),
  links: z
    .object({ companies: z.boolean().default(true), people: z.boolean().default(false), deals: z.boolean().default(false) })
    .default({ companies: true, people: false, deals: false }),
});
export type ObjectDefInput = z.infer<typeof objectDefInput>;
/** Edits: no defaults, so a rename never resets links or the icon. */
export const objectDefPatch = z.object({
  singular: trimmed(40).min(1).optional(),
  plural: trimmed(40).min(1).optional(),
  icon: z.string().trim().min(1).max(8).optional(),
  links: z.object({ companies: z.boolean().optional(), people: z.boolean().optional(), deals: z.boolean().optional() }).optional(),
});
export const MAX_OBJECT_DEFS = 20;

export type PersonInput = z.infer<typeof personInput>;
export type CompanyInput = z.infer<typeof companyInput>;
export type DealInput = z.infer<typeof dealInput>;
export type TaskInput = z.infer<typeof taskInput>;

export const noteInput = z.object({
  target_type: z.enum(["people", "companies", "deals", "records"]),
  target_id: id,
  body: trimmed(20000).min(1, "Note can't be empty"),
  type: z.enum(["note", "call", "meeting"]).default("note"),
  occurred_at: z.number().int().min(946_684_800_000).max(4_102_444_800_000).optional(),
  /** Chosen by the app when the note is written: sending the same note again (an offline retry) doesn't add it twice. */
  client_id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
});

export const activityPatchInput = z
  .object({
    body: trimmed(20000).min(1, "Note can't be empty").optional(),
    pinned: z.boolean().optional(),
  })
  .refine((v) => v.body !== undefined || v.pinned !== undefined, "Nothing to update");

export const TIMELINE_FILTER_TYPES = ["note", "email", "call", "meeting", "system", "calls_meetings"] as const;
export type TimelineFilterType = (typeof TIMELINE_FILTER_TYPES)[number];
export const timelineFilterSchema = z.enum(TIMELINE_FILTER_TYPES);

export interface NotifyPrefs {
  mention_email: boolean;
  task_email: boolean;
  quote_email: boolean;
}

export const DEFAULT_NOTIFY_PREFS: NotifyPrefs = {
  mention_email: true,
  task_email: true,
  quote_email: true,
};

export const notifyPrefsPatchSchema = z.object({
  mention_email: z.boolean().optional(),
  task_email: z.boolean().optional(),
  quote_email: z.boolean().optional(),
});

export function parseNotifyPrefs(raw: string | null | undefined): NotifyPrefs {
  if (!raw) return { ...DEFAULT_NOTIFY_PREFS };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      mention_email: typeof parsed.mention_email === "boolean" ? parsed.mention_email : true,
      task_email: typeof parsed.task_email === "boolean" ? parsed.task_email : true,
      quote_email: typeof parsed.quote_email === "boolean" ? parsed.quote_email : true,
    };
  } catch {
    return { ...DEFAULT_NOTIFY_PREFS };
  }
}

export const listFilter = z.object({
  field: z.string().regex(/^(?:[a-z][a-z0-9_]{0,40}|custom\.[a-z][a-z0-9_]{0,40})$/),
  op: z.enum(["eq", "neq", "contains", "empty", "not_empty", "gte", "lte"]),
  value: z.string().max(200).optional(),
});
export type ListFilterSpec = z.infer<typeof listFilter>;

export const listQuery = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  q: z.string().trim().max(200).optional(),
  owner_id: z.union([id, z.literal("unassigned")]).optional(),
  stale_days: z.coerce.number().int().min(1).max(365).optional(),
  company_id: id.optional(),
  pipeline_id: id.optional(),
  stage_id: id.optional(),
  object_id: id.optional(),
  tag_id: id.optional(),
  status: z.enum(["open", "done", "all"]).optional(),
  sort: z.enum(LIST_SORTS).optional(),
  filters: z
    .preprocess((v) => {
      if (typeof v !== "string" || !v.trim()) return undefined;
      try {
        return JSON.parse(v);
      } catch {
        return v;
      }
    }, z.array(listFilter).max(10).optional()),
});
export type ListQuery = z.infer<typeof listQuery>;

export const FIELD_TYPES = ["text", "number", "date", "select", "checkbox", "url"] as const;
export const fieldDefInput = z.object({
  /** A core type, or a custom object's id. */
  object_type: z.union([z.enum(["people", "companies", "deals"]), id]),
  label: trimmed(80).min(1),
  type: z.enum(FIELD_TYPES),
  options: z.array(trimmed(80).min(1)).max(100).optional(),
});
export type FieldDefInput = z.infer<typeof fieldDefInput>;

export const stageInput = z.object({
  name: trimmed(80).min(1),
  probability: z.number().int().min(0).max(100).default(0),
  kind: z.enum(["open", "won", "lost"]).default("open"),
  rotting_days: z.number().int().min(1).max(365).default(14),
});
export const pipelineInput = z.object({
  name: trimmed(80).min(1),
  stages: z.array(stageInput).min(1).max(30),
});

export const importInput = z.object({
  rows: z.array(z.record(z.string(), z.unknown())).min(1).max(1000),
});

export const magicLinkInput = z.object({
  email,
  turnstile_token: z.string().max(4096).optional(),
});
export const tokenInput = z.object({ token: z.string().min(20).max(200) });
export const verifyCodeInput = z.object({
  email,
  code: z
    .string()
    .max(32)
    .transform((s) => s.replace(/[\s-]+/g, ""))
    .pipe(z.string().regex(/^\d{6}$/, "Enter the 6-digit code from your email")),
});
export const workspaceInput = z.object({ name: trimmed(80).min(1) });
export const inviteInput = z.object({ email, role: z.enum(["admin", "member", "viewer"]) });
export const roleInput = z.object({ role: z.enum(["admin", "member", "viewer"]) });
export const profileInput = z.object({ name: trimmed(120).min(1) });

/** Live-update message pushed from the workspace Durable Object to browsers. */
export interface ChangeEvent {
  type: "change";
  object_type: ObjectType | "activities" | "pipelines" | "fields" | "objects" | "reports" | "quotes" | "products" | "tags" | "notifications";
  id: string | null;
  op: "create" | "update" | "delete" | "restore";
  actor_id: string | null;
}

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

// ---------------------------------------------------------------- Phase 2

export const apiKeyInput = z.object({
  name: trimmed(80).min(1, "Name is required"),
  role: z.enum(["member", "viewer"]).default("member"),
});

/** Event names a webhook can subscribe to ("*" = everything). */
export const WEBHOOK_EVENTS = [
  "people.created", "people.updated", "people.deleted", "people.merged",
  "companies.created", "companies.updated", "companies.deleted", "companies.merged",
  "deals.created", "deals.updated", "deals.deleted", "deals.stage_changed",
  "tasks.created", "tasks.updated", "tasks.deleted",
  "records.created", "records.updated", "records.deleted",
  "quotes.created", "quotes.sent", "quotes.accepted", "quotes.declined",
  "activities.created",
] as const;

export const webhookInput = z.object({
  url: z.url({ protocol: /^https$/, hostname: z.regexes.domain }).max(2048),
  events: z.array(z.enum([...WEBHOOK_EVENTS, "*"])).min(1).max(WEBHOOK_EVENTS.length + 1),
});

const automationTrigger = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("record_created"),
    object_type: z.enum(["people", "companies", "deals", "records"]),
    /** With object_type "records": which custom object. */
    object_id: id.optional(),
  }),
  z.object({ type: z.literal("stage_changed"), stage_id: id }),
  z.object({ type: z.literal("deal_won") }),
  z.object({ type: z.literal("deal_lost") }),
]);
const automationAction = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("create_task"),
    title: trimmed(300).min(1),
    due_in_days: z.number().int().min(0).max(365).default(0),
    assign_to: z.enum(["owner", "actor", "unassigned"]).default("owner"),
  }),
  z.object({ type: z.literal("set_owner"), user_id: id }),
  z.object({ type: z.literal("notify_owner"), subject: trimmed(200).min(1), message: trimmed(5000).min(1) }),
]);
export const automationInput = z.object({
  name: trimmed(120).min(1, "Name is required"),
  trigger: automationTrigger,
  /** Wait this long before acting; with a delay, actions only run if the record still matches. */
  delay_minutes: z.number().int().min(0).max(60 * 24 * 90).default(0),
  actions: z.array(automationAction).min(1).max(5),
  enabled: z.boolean().default(true),
});
export type AutomationInput = z.infer<typeof automationInput>;
export type AutomationTrigger = z.infer<typeof automationTrigger>;
export type AutomationAction = z.infer<typeof automationAction>;

export const mergeInput = z.object({ duplicate_id: id });

export const sendEmailInput = z.object({
  person_id: id,
  deal_id: optionalId,
  subject: trimmed(300).min(1, "Subject is required"),
  body: trimmed(20000).min(1, "Message can't be empty"),
  attachment_ids: z.array(id).max(5).optional(),
});
