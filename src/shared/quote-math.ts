/**
 * Pure quote status and integer-minor-unit total calculations.
 * Kept Zod-free so the browser never pulls Zod into its bundle.
 */

export const QUOTE_STATUSES = ["draft", "sent", "accepted", "declined"] as const;
export type QuoteStatus = (typeof QUOTE_STATUSES)[number];

export interface QuoteLineCalcInput {
  quantity_milli: number;
  unit_price_minor: number;
  discount_bp?: number;
}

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
export function computeTotals(lines: QuoteLineCalcInput[], discountBp = 0, taxBp = 0): Totals {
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
