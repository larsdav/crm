/**
 * Reports: a small, safe query language.
 *
 * A report is a JSON spec ("sum of amount of deals, grouped by stage, closed
 * this quarter"). The server compiles it to SQL using only the fixed
 * expressions in the field catalog below; user input and AI output only ever
 * pick from the catalog or become bound parameters. Plain-English questions are
 * turned into a spec by the AI, validated exactly like a hand-built one, and the
 * spec is shown back to the user as a sentence so they can see what was counted.
 */
import { z } from "zod";
import { BUCKETS, DATE_PRESETS, MEASURES, OPS, REPORT_OBJECTS, type ReportSpec } from "./report-core";

// Catalog, constants and helpers live in ./report-core (no zod) so the web bundle can use them cheaply.
export * from "./report-core";

const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const filterValue = z.union([z.string().max(200), z.number().finite(), z.boolean(), z.array(z.string().max(200)).max(50)]);
export const reportSpec = z.object({
  object: z.enum(REPORT_OBJECTS),
  object_id: z.string().regex(ID).optional(),
  measure: z.object({ fn: z.enum(MEASURES), field: z.string().max(80).optional() }).default({ fn: "count" }),
  group_by: z.object({ field: z.string().max(80), bucket: z.enum(BUCKETS).optional() }).nullable().optional(),
  filters: z
    .array(z.object({ field: z.string().max(80), op: z.enum(OPS), value: filterValue.optional() }))
    .max(10)
    .default([]),
  date: z
    .object({
      field: z.string().max(80),
      range: z.union([z.enum(DATE_PRESETS), z.object({ from: z.iso.date().optional(), to: z.iso.date().optional() })]),
    })
    .nullable()
    .optional(),
  sort: z.enum(["value_desc", "value_asc", "label_asc", "label_desc"]).optional(),
  limit: z.number().int().min(1).max(100).default(25),
  chart: z.enum(["bar", "table", "number"]).optional(),
  /** Money is never summed across currencies; defaults to the workspace's most common one. */
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
});

// Compile-time check that the hand-written ReportSpec and the schema agree, both ways.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const specMatchesSchema: Same<ReportSpec, z.infer<typeof reportSpec>> = true;
void specMatchesSchema;
