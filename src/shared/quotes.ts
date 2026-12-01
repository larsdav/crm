/**
 * Quotes: schemas and totals. Totals are computed here, in integer minor units,
 * by both the browser (live preview) and the Worker (what's stored and printed),
 * so the two can never disagree.
 */
import { z } from "zod";

const id = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, "Invalid id");
const text = (max: number) => z.string().trim().max(max);
/** Basis points: 1250 = 12.5%. */
const bp = z.number().int().min(0).max(10_000);

export const productInput = z.object({
  name: text(200).min(1, "Name is required"),
  sku: text(64).nullable().optional(),
  description: text(2000).nullable().optional(),
  unit_price_minor: z.number().int().min(0).max(1e13),
  currency: z.string().regex(/^[A-Z]{3}$/).default("USD"),
  active: z.boolean().default(true),
});
export type ProductInput = z.infer<typeof productInput>;

export const quoteLineInput = z.object({
  product_id: id.nullable().optional(),
  name: text(200).min(1, "Each line needs a name"),
  description: text(2000).nullable().optional(),
  /** Quantity in thousandths (1.5 hours = 1500), so decimals stay exact. */
  quantity_milli: z.number().int().min(1, "Quantity must be more than 0").max(1e9),
  unit_price_minor: z.number().int().min(0).max(1e13),
  discount_bp: bp.default(0),
});
export type QuoteLineInput = z.infer<typeof quoteLineInput>;

export const quoteInput = z.object({
  deal_id: id,
  title: text(200).nullable().optional(),
  valid_until: z.iso.date().nullable().optional(),
  discount_bp: bp.default(0),
  tax_bp: bp.optional(),
  tax_label: text(40).nullable().optional(),
  notes: text(10_000).nullable().optional(),
  terms: text(10_000).nullable().optional(),
  lines: z.array(quoteLineInput).max(200).default([]),
});
export type QuoteInput = z.infer<typeof quoteInput>;
/** Edits: everything optional, no defaults (so a partial save never resets fields). */
export const quotePatch = z.object({
  title: text(200).nullable().optional(),
  valid_until: z.iso.date().nullable().optional(),
  discount_bp: bp.optional(),
  tax_bp: bp.optional(),
  tax_label: text(40).nullable().optional(),
  notes: text(10_000).nullable().optional(),
  terms: text(10_000).nullable().optional(),
  lines: z.array(quoteLineInput).max(200).optional(),
});

export const quoteSettingsInput = z.object({
  /** Seller block printed at the top of every quote. */
  seller: text(1000).default(""),
  default_terms: text(10_000).default(""),
  default_tax_bp: bp.default(0),
  tax_label: text(40).default("Tax"),
  valid_days: z.number().int().min(1).max(365).default(30),
  paper: z.enum(["letter", "a4"]).default("letter"),
});
export type QuoteSettings = z.infer<typeof quoteSettingsInput>;

export const QUOTE_STATUSES = ["draft", "sent", "accepted", "declined"] as const;
export type QuoteStatus = (typeof QUOTE_STATUSES)[number];

export interface Totals {
  lines: number[];
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
}

/** Half away from zero, on integers only. */
const round = (n: number) => (n < 0 ? -Math.round(-n) : Math.round(n));

/**
 * line = qty × price − line discount (rounded per line, like an invoice);
 * subtotal = Σ lines; discount = subtotal × quote discount;
 * tax = (subtotal − discount) × tax rate; total = subtotal − discount + tax.
 */
export function computeTotals(lines: Pick<QuoteLineInput, "quantity_milli" | "unit_price_minor" | "discount_bp">[], discountBp = 0, taxBp = 0): Totals {
  const lineTotals = lines.map((l) => {
    const gross = (l.quantity_milli * l.unit_price_minor) / 1000;
    return round(gross - (gross * (l.discount_bp ?? 0)) / 10_000);
  });
  const subtotal = lineTotals.reduce((a, b) => a + b, 0);
  const discount = round((subtotal * discountBp) / 10_000);
  const tax = round(((subtotal - discount) * taxBp) / 10_000);
  return { lines: lineTotals, subtotal, discount, tax, total: subtotal - discount + tax };
}

export const formatQty = (milli: number) => (milli / 1000).toLocaleString("en-US", { maximumFractionDigits: 3 });
export const formatPct = (bpv: number) => `${(bpv / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;
