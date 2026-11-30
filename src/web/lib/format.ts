const moneyFormatters = new Map<string, Intl.NumberFormat>();

export function money(minor: number | null | undefined, currency = "USD", compact = false): string {
  if (minor == null) return "—";
  const key = `${currency}:${compact}`;
  let f = moneyFormatters.get(key);
  if (!f) {
    f = new Intl.NumberFormat(undefined, {
      style: "currency",
      currency,
      notation: compact ? "compact" : "standard",
      maximumFractionDigits: compact ? 1 : 2,
    });
    moneyFormatters.set(key, f);
  }
  return f.format(minor / 100);
}

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
export function relative(ts: number | null | undefined): string {
  if (!ts) return "—";
  const diff = ts - Date.now();
  const abs = Math.abs(diff);
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 365 * 864e5],
    ["month", 30 * 864e5],
    ["week", 7 * 864e5],
    ["day", 864e5],
    ["hour", 36e5],
    ["minute", 6e4],
  ];
  for (const [unit, ms] of units) if (abs >= ms) return rtf.format(Math.round(diff / ms), unit);
  return "just now";
}

const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const dateTimeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
export const date = (ts: number | string | null | undefined) =>
  ts == null || ts === "" ? "—" : dateFmt.format(typeof ts === "string" ? new Date(`${ts}T00:00:00`) : new Date(ts));
export const dateTime = (ts: number | null | undefined) => (ts == null ? "—" : dateTimeFmt.format(new Date(ts)));

export function personName(p: Record<string, unknown>): string {
  return [p.first_name, p.last_name].filter(Boolean).join(" ") || "Unnamed";
}

export function recordTitle(type: string, r: Record<string, unknown>): string {
  if (type === "people") return personName(r);
  if (type === "tasks") return String(r.title ?? "");
  return String(r.name ?? "");
}

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("");
}

/** yyyy-mm-dd for <input type="date"> from epoch ms (local time). */
export function toDateInput(ts: number | null | undefined): string {
  if (!ts) return "";
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
/** 5pm (end of the working day) on the chosen local date as epoch ms, or null. */
export function fromDateInput(v: string): number | null {
  if (!v) return null;
  const [y, m, d] = v.split("-").map(Number);
  return new Date(y, m - 1, d, 17, 0, 0).getTime();
}

export const TYPE_LABEL: Record<string, { one: string; many: string }> = {
  people: { one: "Person", many: "People" },
  companies: { one: "Company", many: "Companies" },
  deals: { one: "Deal", many: "Deals" },
  tasks: { one: "Task", many: "Tasks" },
  records: { one: "Record", many: "Records" },
  activities: { one: "Note", many: "Notes" },
};
