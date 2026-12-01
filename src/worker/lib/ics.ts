/**
 * RFC 5545 iCalendar (.ics) generator for tasks and deal close dates.
 * Escapes special characters and folds lines at 75 octets.
 */

export interface CalendarEvent {
  uid: string;
  summary: string;
  description?: string | null;
  url?: string;
  /** Either an ISO YYYY-MM-DD all-day date, or an epoch-ms timestamp. */
  allDayDate?: string;
  startMs?: number;
  endMs?: number;
  location?: string | null;
  updatedMs?: number;
}

function escapeIcs(s: string): string {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

function foldLine(line: string): string {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const out: string[] = [];
  let cur = "";
  let curLen = 0;
  for (const ch of line) {
    const chLen = new TextEncoder().encode(ch).length;
    const limit = out.length === 0 ? 75 : 74; // leading space takes 1 octet on continuations
    if (curLen + chLen > limit) {
      out.push(cur);
      cur = ch;
      curLen = chLen;
    } else {
      cur += ch;
      curLen += chLen;
    }
  }
  if (cur) out.push(cur);
  return out.join("\r\n ");
}

function fmtUtc(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

function fmtDate(iso: string): string {
  return iso.slice(0, 10).replace(/-/g, "");
}

function nextDate(iso: string): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10).replace(/-/g, "");
}

export function buildIcsFeed(calName: string, events: CalendarEvent[], now = Date.now()): string {
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Clearline CRM//Calendar Feed//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeIcs(calName)}`,
  ];
  const stamp = fmtUtc(now);
  for (const e of events) {
    lines.push("BEGIN:VEVENT");
    lines.push(`UID:${escapeIcs(e.uid)}`);
    lines.push(`DTSTAMP:${fmtUtc(e.updatedMs ?? now)}`);
    if (e.allDayDate) {
      lines.push(`DTSTART;VALUE=DATE:${fmtDate(e.allDayDate)}`);
      lines.push(`DTEND;VALUE=DATE:${nextDate(e.allDayDate)}`);
    } else if (e.startMs != null) {
      lines.push(`DTSTART:${fmtUtc(e.startMs)}`);
      lines.push(`DTEND:${fmtUtc(e.endMs ?? e.startMs + 30 * 60_000)}`);
    } else {
      lines.push(`DTSTART:${stamp}`);
    }
    lines.push(`SUMMARY:${escapeIcs(e.summary)}`);
    if (e.location) lines.push(`LOCATION:${escapeIcs(e.location)}`);
    if (e.description) lines.push(`DESCRIPTION:${escapeIcs(e.description)}`);
    if (e.url) lines.push(`URL:${e.url}`);
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(foldLine).join("\r\n")}\r\n`;
}
