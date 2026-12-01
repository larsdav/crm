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
});

/** Substitute {{variable}} tokens safely in email templates. */
export function renderEmailTemplate(template: string, vars: Record<string, string | null | undefined>): string {
  return template.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_m, key: string) => {
    const val = vars[key.toLowerCase()];
    return val != null ? String(val) : "";
  });
}
