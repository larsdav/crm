import { zonedParts } from "../../shared/booking";
import type { ReportSpec } from "../../shared/report-core";
import { workspaceStub } from "./context";
import { sendMail } from "./mail";

export interface ReportScheduleRow {
  id: string;
  report_id: string;
  report_name: string;
  report_spec: ReportSpec;
  name: string;
  recipients: string[];
  cadence: "daily" | "weekly" | "monthly";
  day_of_week: number;
  hour_utc: number;
  timezone?: string;
  enabled: boolean;
  last_sent_at: number | null;
  created_by?: string;
}

export interface ReportRunSummary {
  rows: { label: string | null; value: number; count: number }[];
  total: { value: number; count: number };
  value_type: "count" | "number" | "money";
  currency: string | null;
}

/**
 * Whether a report schedule should fire during this hour: its hour, weekday and month day are
 * read in its own time zone, so "9am Monday" stays 9am Monday across daylight-saving changes.
 */
export function isScheduleDue(
  s: Pick<ReportScheduleRow, "enabled" | "cadence" | "day_of_week" | "hour_utc" | "last_sent_at" | "timezone">,
  nowMs: number,
): boolean {
  if (!s.enabled) return false;
  if (s.last_sent_at && nowMs - s.last_sent_at < 20 * 3600_000) return false;
  const local = zonedParts(nowMs, s.timezone || "UTC");
  if (local.h !== s.hour_utc) return false;
  if (s.cadence === "weekly" && local.dow !== s.day_of_week) return false;
  if (s.cadence === "monthly" && local.d !== 1) return false;
  return true;
}

function formatMetric(value: number, type: ReportRunSummary["value_type"], currency: string | null): string {
  if (type === "money") {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: currency || "USD", maximumFractionDigits: 0 }).format(value / 100);
  }
  return Number.isInteger(value) ? value.toLocaleString("en-US") : value.toFixed(1);
}

export function formatReportDigestEmail(
  workspaceName: string,
  scheduleName: string,
  reportName: string,
  result: ReportRunSummary,
  reportUrl: string,
): { subject: string; text: string } {
  const totalFormatted = formatMetric(result.total.value, result.value_type, result.currency);
  const lines: string[] = [
    `${workspaceName} — Scheduled Report`,
    `${scheduleName} (${reportName})`,
    "",
    `Total: ${totalFormatted} (${result.total.count} records)`,
    "",
  ];
  if (result.rows.length) {
    lines.push("Breakdown:");
    for (const row of result.rows.slice(0, 20)) {
      const label = row.label || "(Empty)";
      lines.push(`  • ${label}: ${formatMetric(row.value, result.value_type, result.currency)} (${row.count})`);
    }
    if (result.rows.length > 20) lines.push(`  …and ${result.rows.length - 20} more rows`);
  } else {
    lines.push("No matching records for this period.");
  }
  lines.push("", `Open full report: ${reportUrl}`);
  return {
    subject: `[${workspaceName}] ${scheduleName}: ${totalFormatted}`,
    text: lines.join("\n"),
  };
}

/** Deliver one scheduled report immediately (used by cron and manual Send Now). */
/** Lower-cased emails of everyone in the workspace (scheduled reports only go to them). */
export async function memberEmails(env: Env, workspaceId: string): Promise<Set<string>> {
  const rows = (await env.DB.prepare(`SELECT lower(u.email) AS email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ?`).bind(workspaceId).all<{ email: string }>()).results;
  return new Set(rows.map((r) => r.email));
}

export async function deliverReportSchedule(
  env: Env,
  wid: string,
  wsName: string,
  schedule: ReportScheduleRow,
  now = Date.now(),
): Promise<number> {
  const stub = workspaceStub(env, wid);
  // The report runs as the person who scheduled it, with their visibility (owner-only workspaces).
  const role = schedule.created_by
    ? (await env.DB.prepare(`SELECT role FROM memberships WHERE workspace_id = ? AND user_id = ?`).bind(wid, schedule.created_by).first<{ role: string }>())?.role
    : undefined;
  if (!role) return 0; // its creator has left the workspace
  const viewer = { userId: schedule.created_by!, isAdmin: role === "owner" || role === "admin" };
  const result = (await stub.runReport(schedule.report_spec, schedule.created_by!, now, viewer)) as unknown as ReportRunSummary;
  const reportUrl = `${env.APP_URL}/w/${wid}/reports?report=${schedule.report_id}`;
  const { subject, text } = formatReportDigestEmail(wsName, schedule.name, schedule.report_name, result, reportUrl);

  const members = await memberEmails(env, wid);
  let sent = 0;
  for (const to of schedule.recipients.filter((r) => members.has(r.trim().toLowerCase()))) {
    if (!(await stub.reserveDaily("email", undefined, now))) break;
    await sendMail(env, {
      from: { email: env.MAIL_FROM, name: `${wsName} via Clearline` },
      to,
      subject,
      text,
    });
    sent++;
  }
  if (sent > 0) await stub.markReportScheduleSent(schedule.id, now);
  return sent;
}

/** Run all due scheduled reports for a single workspace. Returns total emails sent. */
export async function runWorkspaceReportSchedules(env: Env, wid: string, now = Date.now()): Promise<number> {
  const ws = await env.DB.prepare(`SELECT id, name FROM workspaces WHERE id = ?`).bind(wid).first<{ id: string; name: string }>();
  if (!ws) return 0;
  const stub = workspaceStub(env, wid);
  const schedules = (await stub.listReportSchedules()) as unknown as ReportScheduleRow[];
  let totalSent = 0;
  for (const s of schedules) {
    if (!isScheduleDue(s, now)) continue;
    try {
      totalSent += await deliverReportSchedule(env, wid, ws.name, s, now);
    } catch (err) {
      console.error(JSON.stringify({ level: "warn", where: "report-scheduler", wid, schedule: s.id, error: String(err) }));
    }
  }
  return totalSent;
}
