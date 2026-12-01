/**
 * Shared schemas and helpers for saved views, multi-filters, bulk actions,
 * email templates, web-to-lead forms, deal contacts, and public quote actions.
 */
import { z } from "zod";

const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const id = z.string().regex(ID, "Invalid id");
const text = (max: number) => z.string().trim().max(max);

export const FILTER_OPS = ["eq", "neq", "contains", "empty", "not_empty", "gte", "lte"] as const;
export type ListFilterOp = (typeof FILTER_OPS)[number];

export const listFilterSchema = z.object({
  field: z.string().regex(/^(?:[a-z][a-z0-9_]{0,40}|custom\.[a-z][a-z0-9_]{0,40})$/, "Invalid filter field"),
  op: z.enum(FILTER_OPS),
  value: z.string().max(200).optional(),
});
export type ListFilter = z.infer<typeof listFilterSchema>;

export const savedViewConfigSchema = z.object({
  q: z.string().max(200).optional(),
  sort: z.enum(["updated_desc", "created_desc", "name_asc", "close_date_asc", "due_asc"]).optional(),
  owner_id: z.string().max(64).optional(),
  stage_id: id.optional(),
  pipeline_id: id.optional(),
  status: z.enum(["open", "done", "all"]).optional(),
  filters: z.array(listFilterSchema).max(10).default([]),
});
export type SavedViewConfig = z.infer<typeof savedViewConfigSchema>;

export const savedViewInput = z.object({
  object_type: z.enum(["people", "companies", "deals", "tasks", "records"]),
  object_id: id.nullable().optional(),
  name: text(80).min(1, "View name is required"),
  config: savedViewConfigSchema.default({ filters: [] }),
  shared: z.boolean().default(true),
});

export const savedViewPatch = z.object({
  name: text(80).min(1).optional(),
  config: savedViewConfigSchema.optional(),
  shared: z.boolean().optional(),
});

export const bulkActionInput = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("delete"),
    ids: z.array(id).min(1).max(200),
  }),
  z.object({
    action: z.literal("update"),
    ids: z.array(id).min(1).max(200),
    patch: z.object({
      owner_id: id.nullable().optional(),
      stage_id: id.optional(),
      company_id: id.nullable().optional(),
      assignee_id: id.nullable().optional(),
      custom: z.record(z.string().max(40), z.union([z.string().max(2000), z.number().finite(), z.boolean(), z.null()])).optional(),
    }),
  }),
  z.object({
    action: z.literal("tag"),
    ids: z.array(id).min(1).max(200),
    tag_id: id,
    mode: z.enum(["add", "remove"]).default("add"),
  }),
]);

export const emailTemplateInput = z.object({
  name: text(100).min(1, "Template name is required"),
  subject: text(300).min(1, "Subject is required"),
  body: z.string().trim().min(1, "Body is required").max(20_000),
});

export const dealContactInput = z.object({
  person_id: id,
  role: text(60).default(""),
});

export const FORM_FIELD_TYPES = ["text", "email", "phone", "company", "textarea", "select"] as const;
export const leadFormFieldSchema = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,30}$/, "Invalid field key"),
  label: text(80).min(1),
  type: z.enum(FORM_FIELD_TYPES),
  required: z.boolean().default(false),
  options: z.array(text(80).min(1)).max(20).optional(),
});
export type LeadFormField = z.infer<typeof leadFormFieldSchema>;

export const DEFAULT_FORM_FIELDS: LeadFormField[] = [
  { key: "name", label: "Your name", type: "text", required: true },
  { key: "email", label: "Work email", type: "email", required: true },
  { key: "company", label: "Company", type: "company", required: false },
  { key: "phone", label: "Phone", type: "phone", required: false },
  { key: "message", label: "How can we help?", type: "textarea", required: false },
];

export const leadFormInput = z.object({
  name: text(100).min(1, "Form name is required"),
  heading: text(140).default("Get in touch"),
  description: text(500).default("Tell us a little about what you're looking for."),
  submit_label: text(60).default("Send message"),
  success_message: text(300).default("Thanks! We've received your message and will be in touch soon."),
  fields: z.array(leadFormFieldSchema).min(1).max(15).default(DEFAULT_FORM_FIELDS),
  create_deal: z.boolean().default(true),
  pipeline_id: id.nullable().optional(),
  stage_id: id.nullable().optional(),
  owner_id: id.nullable().optional(),
  enabled: z.boolean().default(true),
});

export const leadFormPatch = leadFormInput.partial();

export const publicQuoteDecisionInput = z.object({
  name: text(120).min(1, "Please enter your name"),
  email: z.string().trim().email("Enter a valid email").max(254).optional().or(z.literal("")),
  note: text(2000).optional(),
  turnstile_token: z.string().max(4096).optional(),
});

export const sequenceStepSchema = z.object({
  delay_days: z.number().int().min(0).max(90).default(0),
  subject: text(300).min(1, "Step subject is required"),
  body: z.string().trim().min(1, "Step body is required").max(20_000),
});
export type SequenceStep = z.infer<typeof sequenceStepSchema>;

export const sequenceInput = z.object({
  name: text(100).min(1, "Sequence name is required"),
  steps: z.array(sequenceStepSchema).min(1, "Add at least one step").max(10),
  enabled: z.boolean().default(true),
  auto_send: z.boolean().default(false),
  weekdays_only: z.boolean().default(true),
  send_start_hour: z.number().int().min(0).max(23).default(8),
  send_end_hour: z.number().int().min(1).max(24).default(18),
  timezone: text(64).default("UTC"),
});

export const sequencePatch = sequenceInput.partial();

export const sequenceEnrollInput = z.object({
  person_id: id,
});

// ------------------------------------------------------------------ Pipeline editor
export const pipelineStageEditSchema = z.object({
  id: id.optional(),
  name: text(80).min(1, "Stage name is required"),
  probability: z.number().int().min(0).max(100),
  kind: z.enum(["open", "won", "lost"]).default("open"),
  rotting_days: z.number().int().min(0).max(365).default(14),
});

export const pipelineUpdateInput = z.object({
  name: text(80).min(1).optional(),
  stages: z.array(pipelineStageEditSchema).min(2, "Keep at least 2 stages").max(20).optional(),
});

// ------------------------------------------------------------------ Revenue goals
export const revenueGoalInput = z.object({
  period: z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2]|Q[1-4])$/, "Use YYYY-MM or YYYY-Q1..Q4"),
  owner_id: id.nullable().optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).default("USD"),
  target_minor: z.number().int().min(100).max(1e15),
});

// ------------------------------------------------------------------ Global tags
export const TAG_COLORS = ["slate", "indigo", "emerald", "amber", "rose", "sky", "violet"] as const;
export type TagColor = (typeof TAG_COLORS)[number];

export const tagInput = z.object({
  name: text(40).min(1, "Tag name is required"),
  color: z.enum(TAG_COLORS).default("indigo"),
});

export const recordTagsInput = z.object({
  tag_ids: z.array(id).max(20),
});

// ------------------------------------------------------------------ Meeting booking links
export const bookingLinkInput = z.object({
  name: text(100).optional(),
  title: text(140).min(1, "Meeting title is required"),
  description: text(500).default(""),
  duration_min: z.number().int().min(10).max(240).default(30),
  days_of_week: z.array(z.number().int().min(0).max(6)).min(1).max(7).default([1, 2, 3, 4, 5]),
  start_hour: z.number().int().min(0).max(22).default(9),
  end_hour: z.number().int().min(1).max(24).default(17),
  timezone: text(64).default("UTC"),
  location: text(200).default("Video call"),
  create_deal: z.boolean().default(false),
  enabled: z.boolean().default(true),
});

export const bookingLinkPatch = bookingLinkInput.partial();

export const publicBookingSubmitInput = z.object({
  name: text(120).min(1, "Please enter your name"),
  email: z.string().trim().email("Enter a valid email").max(254),
  company: text(120).optional(),
  notes: text(1000).optional(),
  start_at: z.number().int().positive(),
  _hp: z.string().max(200).optional(),
  turnstile_token: z.string().max(4096).optional(),
});

// ------------------------------------------------------------------ Slack / Teams alerts
export const CHAT_ALERT_EVENTS = ["deal_won", "quote_accepted", "lead_submitted", "booking_created"] as const;
export type ChatAlertEvent = (typeof CHAT_ALERT_EVENTS)[number];

export const chatAlertInput = z.object({
  name: text(80).min(1, "Alert name is required"),
  provider: z.enum(["slack", "teams"]),
  url: z.string().trim().url("Enter a valid https:// webhook URL").max(500),
  events: z.array(z.enum(CHAT_ALERT_EVENTS)).min(1, "Choose at least one event"),
  enabled: z.boolean().default(true),
});

export const chatAlertPatch = chatAlertInput.partial();

export const RECURRENCE_LABELS: Record<string, string> = {
  daily: "Daily",
  weekly: "Weekly",
  biweekly: "Every 2 weeks",
  monthly: "Monthly",
};

/** Substitute {{variable}} tokens safely in email templates. */
export function renderEmailTemplate(template: string, vars: Record<string, string | null | undefined>): string {
  return template.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_m, key: string) => {
    const val = vars[key.toLowerCase()];
    return val != null ? String(val) : "";
  });
}
