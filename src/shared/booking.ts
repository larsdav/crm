/**
 * Booking-link slot grid, shared by the public booking page (to offer times)
 * and the Worker (to accept only those times). Hours are in the link's own
 * time zone, including daylight-saving changes. Self-contained (no imports).
 */
export interface SlotRules {
  days_of_week: number[]; // 0 = Sunday, in the link's time zone
  start_hour: number;
  end_hour: number;
  duration_min: number;
  timezone: string;
}

const offsetCache = new Map<string, Intl.DateTimeFormat>();
function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = offsetCache.get(timeZone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    } catch {
      f = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    }
    offsetCache.set(timeZone, f);
  }
  return f;
}

/** Wall-clock parts of an instant in a time zone. */
export function zonedParts(ms: number, timeZone: string): { y: number; m: number; d: number; h: number; min: number; dow: number } {
  const p = Object.fromEntries(zoneFormatter(timeZone).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const y = Number(p.year);
  const m = Number(p.month);
  const d = Number(p.day);
  return { y, m, d, h: Number(p.hour), min: Number(p.minute), dow: new Date(Date.UTC(y, m - 1, d)).getUTCDay() };
}

/** The instant when the clock in `timeZone` shows y-m-d h:min (DST-aware). */
export function zonedTimeToUtc(y: number, m: number, d: number, h: number, min: number, timeZone: string): number {
  const want = Date.UTC(y, m - 1, d, h, min);
  let guess = want;
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(guess, timeZone);
    const shown = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min);
    if (shown === want) return guess;
    guess += want - shown;
  }
  return guess;
}

/** Slot start times from `fromMs` for `days` calendar days, in the link's zone. */
export function slotStarts(rules: SlotRules, fromMs: number, days: number): number[] {
  const out: number[] = [];
  const start = zonedParts(fromMs, rules.timezone);
  for (let i = 0; i < days; i++) {
    const day = new Date(Date.UTC(start.y, start.m - 1, start.d + i));
    if (!rules.days_of_week.includes(day.getUTCDay())) continue;
    for (let min = rules.start_hour * 60; min + rules.duration_min <= rules.end_hour * 60; min += rules.duration_min) {
      out.push(zonedTimeToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), Math.floor(min / 60), min % 60, rules.timezone));
    }
  }
  return out;
}

/** Whether `startAt` is one of the link's slots (right day, inside hours, on the grid). */
export function isValidSlot(rules: SlotRules, startAt: number): boolean {
  const p = zonedParts(startAt, rules.timezone);
  return slotStarts(rules, zonedTimeToUtc(p.y, p.m, p.d, 0, 0, rules.timezone), 1).includes(startAt);
}
