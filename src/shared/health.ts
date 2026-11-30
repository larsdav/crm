/**
 * Deal health signals: simple, explainable rules (no AI), shared by the API
 * and the UI so the board, deal page and Today view always agree.
 */
export interface DealLike {
  stage_kind?: unknown;
  close_date?: unknown;
  last_activity_at?: unknown;
  created_at?: unknown;
  stage_changed_at?: unknown;
  open_tasks?: unknown;
  contact_count?: unknown;
}

export interface Signal {
  code: "gone_quiet" | "past_close_date" | "no_next_step" | "single_threaded" | "stuck_in_stage";
  label: string;
  severity: "high" | "medium";
}

const DAY = 86_400_000;

/** The calendar date where the code is running: the user's own day in a browser, UTC on the server. */
export function localDay(now = Date.now()): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** `today` (YYYY-MM-DD) is the day a close date is compared with; it defaults to the local day. */
export function dealSignals(d: DealLike, now = Date.now(), today = localDay(now)): Signal[] {
  if (d.stage_kind !== "open") return [];
  const out: Signal[] = [];
  const lastTouch = Number(d.last_activity_at ?? d.created_at ?? now);
  const quietDays = Math.floor((now - lastTouch) / DAY);
  if (typeof d.close_date === "string" && d.close_date < today) {
    out.push({ code: "past_close_date", label: "Close date has passed", severity: "high" });
  }
  if (quietDays >= 14) out.push({ code: "gone_quiet", label: `No activity in ${quietDays} days`, severity: quietDays >= 30 ? "high" : "medium" });
  if (d.open_tasks !== undefined && Number(d.open_tasks) === 0) out.push({ code: "no_next_step", label: "No next step scheduled", severity: "medium" });
  if (d.contact_count !== undefined && Number(d.contact_count) <= 1) out.push({ code: "single_threaded", label: "Only one contact involved", severity: "medium" });
  const inStage = Math.floor((now - Number(d.stage_changed_at ?? d.created_at ?? now)) / DAY);
  if (inStage >= 30) out.push({ code: "stuck_in_stage", label: `${inStage} days in this stage`, severity: "medium" });
  return out;
}
