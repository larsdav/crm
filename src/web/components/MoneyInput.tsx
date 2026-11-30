import { type ComponentProps, useId, useState } from "react";
import { cx, Input } from "./ui";

/*
 * Money entry. The currency symbol sits inside the field as a fixed prefix (it isn't part of
 * the value); while you type anything goes (digits, one decimal point, commas, a pasted
 * "$1,234.50"), and on blur the amount is shown with thousands separators and the currency's
 * decimals: 12500 → 12,500.00. The value in and out is a plain decimal string in major units
 * ("12500", "1234.5", or "" for empty), so callers convert to minor units exactly as before.
 * Digits are grouped en-US style (1,234.50) so what's shown always reads back the same way.
 */

const symbols = new Map<string, { symbol: string; decimals: number; name: string }>();
function currencyInfo(currency: string) {
  let info = symbols.get(currency);
  if (!info) {
    let symbol = currency;
    let decimals = 2;
    let name = currency;
    try {
      const f = new Intl.NumberFormat(undefined, { style: "currency", currency, currencyDisplay: "narrowSymbol" });
      symbol = f.formatToParts(0).find((p) => p.type === "currency")?.value ?? currency;
      decimals = f.resolvedOptions().maximumFractionDigits ?? 2;
      name = new Intl.DisplayNames(undefined, { type: "currency" }).of(currency) ?? currency;
    } catch {
      // Unknown currency code: show the code itself.
    }
    info = { symbol, decimals, name };
    symbols.set(currency, info);
  }
  return info;
}

/** "$1,234.5" → "1234.5": keeps digits, the first decimal point and (if allowed) a leading minus. */
export function cleanMoney(text: string, allowNegative = false): string {
  let out = "";
  let dot = false;
  for (const ch of text) {
    if (ch >= "0" && ch <= "9") out += ch;
    else if (ch === "." && !dot) {
      dot = true;
      out += ch;
    }
  }
  if (out === ".") out = "";
  return allowNegative && out && text.trim().startsWith("-") ? `-${out}` : out;
}

/** "12500" → "12,500.00" (en-US grouping, the currency's own decimals); "" stays "". */
export function formatMoneyText(value: string, currency = "USD"): string {
  if (value === "" || !Number.isFinite(Number(value))) return value;
  const { decimals } = currencyInfo(currency);
  return Number(value).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

export function MoneyInput({
  value,
  onValueChange,
  currency = "USD",
  allowNegative = false,
  className,
  onFocus,
  onBlur,
  ...rest
}: Omit<ComponentProps<"input">, "value" | "onChange" | "type"> & {
  /** Major units as a plain decimal string, or "" for no amount. */
  value: string;
  onValueChange: (value: string) => void;
  currency?: string;
  allowNegative?: boolean;
}) {
  const { symbol, name } = currencyInfo(currency || "USD");
  const hintId = useId();
  // What the field shows while focused: exactly what was typed (minus anything that can't be part of an amount).
  const [typing, setTyping] = useState<string | null>(null);
  const describedBy = [rest["aria-describedby"], hintId].filter(Boolean).join(" ");
  // Width utilities size the wrapper (which holds the symbol); everything else styles the input.
  const classes = (className ?? "").split(/\s+/).filter(Boolean);
  const outer = classes.filter((c) => /^(w-|min-w-|max-w-|flex-1|shrink)/.test(c));
  const inner = classes.filter((c) => !outer.includes(c));
  return (
    <div className={cx("relative", !outer.some((c) => c.startsWith("w-")) && "w-full", ...outer)}>
      <span aria-hidden className="pointer-events-none absolute inset-y-0 left-2.5 flex items-center text-sm text-muted">
        {symbol}
      </span>
      <span id={hintId} className="sr-only">
        Amount in {name}
      </span>
      <Input
        {...rest}
        aria-describedby={describedBy}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        className={cx("w-full tabular-nums", ...inner)}
        // Room for the symbol (one character for $, three for CHF).
        style={{ paddingLeft: `calc(0.625rem + ${symbol.length}ch + 0.25rem)` }}
        value={typing ?? formatMoneyText(value, currency)}
        onFocus={(e) => {
          setTyping(formatMoneyText(value, currency));
          onFocus?.(e);
        }}
        onChange={(e) => {
          const allowed = allowNegative ? /[^0-9.,\s-]/g : /[^0-9.,\s]/g;
          setTyping(e.target.value.replace(allowed, ""));
          onValueChange(cleanMoney(e.target.value, allowNegative));
        }}
        onBlur={(e) => {
          setTyping(null);
          onBlur?.(e);
        }}
      />
    </div>
  );
}
