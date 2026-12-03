import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FieldErrors, fieldErrors } from "../../lib/formErrors";
import { useEffect, useState } from "react";
import type { ReportSpec } from "../../../shared/report-core";
import { Badge, Button, Card, Field, Input, QueryError, Select, SkeletonList, useConfirm, useToast } from "../ui";
import { api } from "../../lib/api";

export interface SavedReportSummary {
  id: string;
  name: string;
  spec: ReportSpec;
  created_by: string;
}

interface ReportScheduleItem {
  id: string;
  report_id: string;
  report_name: string;
  name: string;
  recipients: string[];
  cadence: "daily" | "weekly" | "monthly";
  day_of_week: number;
  hour_utc: number;
  timezone?: string;
  enabled: boolean;
  last_sent_at: number | null;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function ScheduledReportsCard({
  wid,
  savedReports,
  activeReportId,
  canEdit,
}: {
  wid: string;
  savedReports: SavedReportSummary[];
  activeReportId: string;
  canEdit: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const q = useQuery({
    queryKey: ["w", wid, "report-schedules"],
    queryFn: () => api<{ items: ReportScheduleItem[] }>(`/w/${wid}/report-schedules`).then((r) => r.items),
  });

  const [adding, setAdding] = useState(false);
  const [reportId, setReportId] = useState(activeReportId);
  const [schedName, setSchedName] = useState("");
  const [recipientsRaw, setRecipientsRaw] = useState("");
  const [cadence, setCadence] = useState<"daily" | "weekly" | "monthly">("weekly");
  const [dayOfWeek, setDayOfWeek] = useState(1);
  const [hourUtc, setHourUtc] = useState(8);
  // The sender's own time zone: "8am" means 8am where they are, all year round.
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  useEffect(() => {
    if (activeReportId) setReportId(activeReportId);
    else if (!reportId && savedReports.length > 0) setReportId(savedReports[0].id);
  }, [activeReportId, savedReports, reportId]);

  const refresh = () => qc.invalidateQueries({ queryKey: ["w", wid, "report-schedules"] });

  const [errs, setErrs] = useState<FieldErrors>({});
  const create = useMutation({
    mutationFn: () => {
      const recipients = recipientsRaw
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      return api(`/w/${wid}/report-schedules`, {
        body: {
          report_id: reportId,
          name: schedName.trim(),
          recipients,
          cadence,
          day_of_week: dayOfWeek,
          hour_utc: hourUtc,
          timezone,
          enabled: true,
        },
      });
    },
    onSuccess: () => {
      refresh();
      setAdding(false);
      setSchedName("");
      setRecipientsRaw("");
      setErrs({});
      toast({ message: "Report schedule created", tone: "info" });
    },
    onError: (e) => setErrs(fieldErrors(e, ["report_id", "name", "recipients", "cadence", "day_of_week", "hour_utc"], { timezone: "Time zone" })),
  });

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => api(`/w/${wid}/report-schedules/${id}`, { method: "PATCH", body: { enabled } }),
    onSuccess: refresh,
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const sendNow = useMutation({
    mutationFn: (id: string) => api<{ sent: number }>(`/w/${wid}/report-schedules/${id}/send-now`, { method: "POST" }),
    onSuccess: (res) => {
      refresh();
      toast({ message: `Sent report to ${res.sent} recipient${res.sent === 1 ? "" : "s"}`, tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/report-schedules/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      refresh();
      toast({ message: "Schedule deleted", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  return (
    <Card
      title="Scheduled report emails"
      actions={
        canEdit && savedReports.length > 0 && !adding ? (
          <Button size="sm" onClick={() => setAdding(true)}>
            Schedule digest
          </Button>
        ) : undefined
      }
    >
      <p className="mb-3 text-sm text-muted">
        Automatically email a summary of any saved report on a daily, weekly, or monthly cadence.
      </p>
      {adding && (
        <form
          className="mb-4 space-y-3 rounded-lg border border-border bg-surface p-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (reportId && schedName.trim() && recipientsRaw.trim() && !create.isPending) create.mutate();
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Saved report" error={errs.report_id}>
              {(p) => (
                <Select {...p} value={reportId} onChange={(e) => setReportId(e.target.value)}>
                  {savedReports.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Digest title" error={errs.name}>
              {(p) => <Input {...p} required value={schedName} onChange={(e) => setSchedName(e.target.value)} placeholder="e.g. Monday Pipeline Brief" />}
            </Field>
          </div>
          <Field label="Recipients" hint="Comma-separated emails of people in this workspace" error={errs.recipients}>
            {(p) => <Input {...p} required value={recipientsRaw} onChange={(e) => setRecipientsRaw(e.target.value)} placeholder="you@company.com, manager@company.com" />}
          </Field>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Cadence" error={errs.cadence}>
              {(p) => (
                <Select {...p} value={cadence} onChange={(e) => setCadence(e.target.value as "daily" | "weekly" | "monthly")}>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly (1st)</option>
                </Select>
              )}
            </Field>
            {cadence === "weekly" && (
              <Field label="Day of week" error={errs.day_of_week}>
                {(p) => (
                  <Select {...p} value={String(dayOfWeek)} onChange={(e) => setDayOfWeek(Number(e.target.value))}>
                    {WEEKDAYS.map((w, i) => (
                      <option key={w} value={i}>
                        {w}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            )}
            <Field label="Send at" hint={`Your time zone (${timezone.replace(/_/g, " ")})`} error={errs.hour_utc}>
              {(p) => (
                <Select {...p} value={String(hourUtc)} onChange={(e) => setHourUtc(Number(e.target.value))}>
                  {Array.from({ length: 24 }, (_, h) => (
                    <option key={h} value={h}>
                      {String(h).padStart(2, "0")}:00
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          </div>
          {errs._ && (
            <p role="alert" className="text-sm text-danger">
              {errs._}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" onClick={() => setAdding(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" variant="primary" loading={create.isPending}>
              Save schedule
            </Button>
          </div>
        </form>
      )}
      {q.isPending ? (
        <SkeletonList rows={2} />
      ) : q.error && !q.data ? (
        <QueryError error={q.error} retry={() => q.refetch()} title="Couldn't load report schedules" />
      ) : !(q.data?.length ?? 0) ? (
        <p className="text-xs text-muted">
          {savedReports.length === 0 ? "Save a report first to schedule recurring email digests." : "No scheduled digests yet."}
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {q.data!.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-2 py-2.5 text-sm">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">{s.name}</span>
                  <Badge tone={s.enabled ? "accent" : "neutral"}>{s.enabled ? "Active" : "Paused"}</Badge>
                  <Badge tone="neutral">
                    {s.cadence === "weekly" ? `Weekly · ${WEEKDAYS[s.day_of_week]}` : s.cadence === "monthly" ? "Monthly (1st)" : "Daily"} at{" "}
                    {String(s.hour_utc).padStart(2, "0")}:00 {(s.timezone ?? "UTC").replace(/_/g, " ")}
                  </Badge>
                </div>
                <p className="mt-0.5 text-xs text-muted">
                  Report: {s.report_name} · To: {s.recipients.join(", ")}
                  {s.last_sent_at ? ` · Last sent ${new Date(s.last_sent_at).toLocaleDateString()}` : ""}
                </p>
              </div>
              {canEdit && (
                <>
                  <Button size="sm" variant="ghost" loading={sendNow.isPending && sendNow.variables === s.id} onClick={() => sendNow.mutate(s.id)}>
                    Send now
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => toggle.mutate({ id: s.id, enabled: !s.enabled })}>
                    {s.enabled ? "Pause" : "Resume"}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-danger"
                    onClick={async () =>
                      (await confirm({ title: `Delete schedule "${s.name}"?`, body: "Recipients will stop receiving this digest.", action: "Delete", danger: true })) &&
                      remove.mutate(s.id)
                    }
                  >
                    Delete
                  </Button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
