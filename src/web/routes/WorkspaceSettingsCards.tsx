import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FieldErrors, fieldErrors } from "../lib/formErrors";
import { type FormEvent, useEffect, useState } from "react";
import { CHAT_ALERT_EVENTS, type ChatAlertEvent, TAG_COLORS, type TagColor } from "../../shared/extras-core";
import { useWorkspace } from "../components/Shell";
import { TagBadge, tagDotClass, useTags } from "../components/TagBadge";
import { Badge, Button, Card, cx, Dialog, Field, Input, QueryError, Select, SkeletonList, useConfirm, useCopy, useToast } from "../components/ui";
import { api, type Pipeline } from "../lib/api";
import { invalidateConfig, usePipelines } from "../lib/hooks";

// ------------------------------------------------------------------ Pipeline & Stage Editor

interface EditableStage {
  id?: string;
  name: string;
  probability: number;
  kind: "open" | "won" | "lost";
  rotting_days: string;
}

export function PipelineEditorCard() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const pipelines = usePipelines(wid);
  const [selectedId, setSelectedId] = useState<string>("");
  const [name, setName] = useState("");
  const [stages, setStages] = useState<EditableStage[]>([]);
  const [creatingNew, setCreatingNew] = useState(false);

  const activePipeline: Pipeline | undefined =
    pipelines.data?.find((p) => p.id === selectedId) ?? pipelines.data?.[0];

  useEffect(() => {
    if (!creatingNew && activePipeline) {
      setSelectedId(activePipeline.id);
      setName(activePipeline.name);
      setStages(
        activePipeline.stages.map((s) => ({
          id: s.id,
          name: s.name,
          probability: s.probability,
          kind: s.kind,
          rotting_days: s.rotting_days != null ? String(s.rotting_days) : "",
        })),
      );
    }
  }, [activePipeline, creatingNew]);

  const startNewPipeline = () => {
    setCreatingNew(true);
    setName("");
    setStages([
      { name: "Qualified", probability: 20, kind: "open", rotting_days: "14" },
      { name: "Proposal", probability: 60, kind: "open", rotting_days: "10" },
      { name: "Won", probability: 100, kind: "won", rotting_days: "" },
      { name: "Lost", probability: 0, kind: "lost", rotting_days: "" },
    ]);
  };

  const save = useMutation({
    mutationFn: () => {
      const cleanStages = stages.map((s) => ({
        id: s.id,
        name: s.name.trim(),
        probability: Math.max(0, Math.min(100, Number(s.probability) || 0)),
        kind: s.kind,
        rotting_days: s.kind === "open" && s.rotting_days.trim() ? Math.max(1, Math.min(365, Number(s.rotting_days) || 14)) : null,
      }));
      if (creatingNew) {
        return api<{ id: string }>(`/w/${wid}/pipelines`, {
          body: { name: name.trim(), stages: cleanStages },
        });
      }
      return api(`/w/${wid}/pipelines/${activePipeline!.id}`, {
        method: "PATCH",
        body: { name: name.trim(), stages: cleanStages },
      });
    },
    onSuccess: (res) => {
      invalidateConfig(qc, wid, "pipelines");
      if (creatingNew && res && typeof (res as { id?: string }).id === "string") {
        setSelectedId((res as { id: string }).id);
      }
      setCreatingNew(false);
      toast({ message: creatingNew ? "Pipeline created" : "Pipeline saved", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const move = (idx: number, dir: -1 | 1) => {
    const next = idx + dir;
    if (next < 0 || next >= stages.length) return;
    setStages((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(next, 0, item);
      return copy;
    });
  };

  const canSave =
    name.trim().length > 0 &&
    stages.length >= 2 &&
    stages.every((s) => s.name.trim().length > 0) &&
    stages.some((s) => s.kind === "won") &&
    stages.some((s) => s.kind === "lost");

  return (
    <Card
      title="Pipelines & stages"
      actions={
        <Button size="sm" onClick={creatingNew ? () => setCreatingNew(false) : startNewPipeline}>
          {creatingNew ? "Cancel new" : "New pipeline"}
        </Button>
      }
    >
      <p className="mb-3 text-sm text-muted">
        Customize deal stages, win probabilities for weighted forecasting, and optional stale-deal alert thresholds (rotting days) per stage.
      </p>
      {pipelines.error ? (
        <QueryError error={pipelines.error} retry={() => pipelines.refetch()} />
      ) : (
        <form
          className="space-y-4"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (canSave && !save.isPending) save.mutate();
          }}
        >
          <div className="flex flex-wrap items-end gap-3">
            {!creatingNew && (pipelines.data?.length ?? 0) > 1 && (
              <div className="w-48">
                <Field label="Select pipeline">
                  {(p) => (
                    <Select {...p} value={selectedId} onChange={(e) => setSelectedId(e.target.value)}>
                      {pipelines.data!.map((pl) => (
                        <option key={pl.id} value={pl.id}>
                          {pl.name}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>
              </div>
            )}
            <div className="min-w-[200px] flex-1">
              <Field label={creatingNew ? "New pipeline name" : "Pipeline name"}>
                {(p) => (
                  <Input
                    {...p}
                    required
                    maxLength={80}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Enterprise sales"
                  />
                )}
              </Field>
            </div>
          </div>

          <div className="space-y-2">
            <div className="hidden grid-cols-[minmax(120px,1fr)_88px_72px_72px_76px] gap-2 px-1 text-[11px] font-medium text-muted sm:grid">
              <span>Stage name</span>
              <span>Type</span>
              <span>Win %</span>
              <span>Stale (d)</span>
              <span className="text-right">Order</span>
            </div>
            {stages.map((st, idx) => (
              // Phones: the name gets its own line and the other settings sit under it.
              <div
                key={st.id ?? `new-${idx}`}
                className="grid grid-cols-[88px_1fr_1fr_auto] items-center gap-2 border-b border-border pb-2 last:border-0 sm:grid-cols-[minmax(120px,1fr)_88px_72px_72px_76px] sm:border-0 sm:pb-0"
              >
                <Input
                  className="col-span-4 sm:col-span-1"
                  aria-label={`Stage ${idx + 1} name`}
                  value={st.name}
                  maxLength={80}
                  onChange={(e) => setStages((prev) => prev.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x)))}
                />
                <Select
                  aria-label={`Stage ${idx + 1} type`}
                  value={st.kind}
                  onChange={(e) => {
                    const kind = e.target.value as "open" | "won" | "lost";
                    setStages((prev) =>
                      prev.map((x, i) =>
                        i === idx
                          ? { ...x, kind, probability: kind === "won" ? 100 : kind === "lost" ? 0 : x.probability }
                          : x,
                      ),
                    );
                  }}
                >
                  <option value="open">Open</option>
                  <option value="won">Won</option>
                  <option value="lost">Lost</option>
                </Select>
                <Input
                  aria-label={`Stage ${idx + 1} win probability`}
                  title="Win %"
                  type="number"
                  min={0}
                  max={100}
                  value={st.probability}
                  onChange={(e) =>
                    setStages((prev) => prev.map((x, i) => (i === idx ? { ...x, probability: Number(e.target.value) || 0 } : x)))
                  }
                />
                <Input
                  aria-label={`Stage ${idx + 1} stale days`}
                  title="Days before a deal here counts as stale"
                  type="number"
                  min={1}
                  max={365}
                  disabled={st.kind !== "open"}
                  placeholder="—"
                  value={st.kind === "open" ? st.rotting_days : ""}
                  onChange={(e) => setStages((prev) => prev.map((x, i) => (i === idx ? { ...x, rotting_days: e.target.value } : x)))}
                />
                <div className="flex items-center justify-end gap-0.5">
                  <button
                    type="button"
                    aria-label="Move up"
                    disabled={idx === 0}
                    onClick={() => move(idx, -1)}
                    className="rounded px-1.5 py-1 text-xs text-muted hover:bg-surface-2 disabled:opacity-30"
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    aria-label="Move down"
                    disabled={idx === stages.length - 1}
                    onClick={() => move(idx, 1)}
                    className="rounded px-1.5 py-1 text-xs text-muted hover:bg-surface-2 disabled:opacity-30"
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    aria-label="Remove stage"
                    disabled={stages.length <= 2}
                    onClick={() => setStages((prev) => prev.filter((_, i) => i !== idx))}
                    className="rounded px-1.5 py-1 text-xs text-muted hover:text-danger disabled:opacity-30"
                  >
                    ×
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              onClick={() =>
                setStages((prev) => {
                  const firstClosed = prev.findIndex((s) => s.kind !== "open");
                  const row: EditableStage = { name: "", probability: 40, kind: "open", rotting_days: "14" };
                  if (firstClosed < 0) return [...prev, row];
                  return [...prev.slice(0, firstClosed), row, ...prev.slice(firstClosed)];
                })
              }
            >
              + Add stage
            </Button>
            <Button type="submit" variant="primary" loading={save.isPending} disabled={!canSave}>
              {creatingNew ? "Create pipeline" : "Save pipeline"}
            </Button>
          </div>
          {!canSave && <p className="text-xs text-muted">Each pipeline needs a name, at least one Won stage, and one Lost stage.</p>}
        </form>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ Global Tags Manager

export function TagsManagerCard() {
  const { wid, isAdmin } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const tags = useTags(wid);
  const [name, setName] = useState("");
  const [color, setColor] = useState<TagColor>("indigo");

  const create = useMutation({
    mutationFn: () => api(`/w/${wid}/tags`, { body: { name: name.trim(), color } }),
    onSuccess: () => {
      setName("");
      invalidateConfig(qc, wid, "tags");
      toast({ message: "Tag created", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/tags/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      invalidateConfig(qc, wid, "tags");
      toast({ message: "Tag deleted", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  return (
    <Card title="Tags & labels">
      <p className="mb-3 text-sm text-muted">
        Color-coded labels you can attach to people, companies, and deals — and filter by in one click from any list.
      </p>
      <form
        className="mb-4 flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim() && !create.isPending) create.mutate();
        }}
      >
        <Input
          aria-label="Tag name"
          placeholder="VIP, Partner, Renewal…"
          maxLength={40}
          className="max-w-xs"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <div className="flex items-center gap-1.5">
          {TAG_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={`Color ${c}`}
              onClick={() => setColor(c)}
              className={cx(
                "size-5 rounded-full",
                tagDotClass(c),
                color === c ? "ring-2 ring-accent ring-offset-2 ring-offset-bg" : "opacity-60 hover:opacity-100",
              )}
            />
          ))}
        </div>
        <Button type="submit" variant="primary" size="sm" loading={create.isPending} disabled={!name.trim()}>
          Add tag
        </Button>
      </form>
      {tags.isPending ? (
        <SkeletonList rows={1} />
      ) : tags.error && !tags.data ? (
        <QueryError error={tags.error} retry={() => tags.refetch()} title="Couldn't load tags" />
      ) : !tags.data?.length ? (
        <p className="text-sm text-muted">No tags yet.</p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {tags.data.map((t) => (
            <div key={t.id} className="inline-flex items-center gap-1.5">
              <TagBadge tag={t} onRemove={isAdmin ? () => remove.mutate(t.id) : undefined} />
              <span className="text-[11px] text-muted">{t.usage_count ?? 0}</span>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ Meeting Booking Links

interface BookingLink {
  id: string;
  title: string;
  description: string;
  duration_min: number;
  days_of_week: number[];
  start_hour: number;
  end_hour: number;
  timezone: string;
  location: string;
  create_deal: boolean;
  enabled: boolean;
  bookings_count: number;
}

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const BOOKING_FIELDS = ["title", "description", "duration_min", "location", "start_hour", "end_hour"] as const;

export function BookingLinksCard() {
  const { wid, canEdit } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const copy = useCopy();
  const confirm = useConfirm();
  const key = ["w", wid, "booking-links"];
  const q = useQuery({ queryKey: key, queryFn: () => api<{ items: BookingLink[] }>(`/w/${wid}/booking-links`).then((r) => r.items) });

  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("30-min intro call");
  const [description, setDescription] = useState("");
  const [duration, setDuration] = useState(30);
  const [days, setDays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [startHour, setStartHour] = useState(9);
  const [endHour, setEndHour] = useState(17);
  const [location, setLocation] = useState("Video call");
  const [createDeal, setCreateDeal] = useState(false);
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);
  const [errs, setErrs] = useState<FieldErrors>({});

  const create = useMutation({
    mutationFn: () =>
      api<BookingLink & { url: string }>(`/w/${wid}/booking-links`, {
        body: {
          title: title.trim(),
          description: description.trim(),
          duration_min: duration,
          days_of_week: days,
          start_hour: startHour,
          end_hour: endHour,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
          location: location.trim() || "Video call",
          create_deal: createDeal,
          enabled: true,
        },
      }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: key });
      setCreatedUrl(r.url);
      setOpen(false);
      setErrs({});
      toast({ message: "Booking link created", tone: "info" });
    },
    onError: (e) => setErrs(fieldErrors(e, BOOKING_FIELDS, { days_of_week: "Available days", timezone: "Time zone", create_deal: "Create deal" })),
  });

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api(`/w/${wid}/booking-links/${id}`, { method: "PATCH", body: { enabled } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/booking-links/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key });
      toast({ message: "Booking link deleted", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const toggleDay = (d: number) =>
    setDays((prev) => (prev.includes(d) ? (prev.length > 1 ? prev.filter((x) => x !== d) : prev) : [...prev, d].sort()));

  return (
    <Card title="Meeting booking links" actions={canEdit && <Button size="sm" onClick={() => setOpen(true)}>New booking link</Button>}>
      <p className="mb-3 text-sm text-muted">
        Share a personal scheduling link so prospects can book directly onto your calendar. Bookings auto-create contacts, log the meeting, and send a `.ics` invite.
      </p>
      {createdUrl && (
        <div className="mb-4 rounded-lg border border-accent/40 bg-accent-soft/30 p-3">
          <p className="mb-2 text-xs font-medium">Share this link now (we don&rsquo;t store the unhashed token again):</p>
          <div className="flex gap-2">
            <Input readOnly value={createdUrl} onFocus={(e) => e.target.select()} />
            <Button size="sm" onClick={() => copy(createdUrl, "Booking link copied")}>
              Copy
            </Button>
          </div>
        </div>
      )}
      {q.isPending ? (
        <SkeletonList rows={2} />
      ) : q.error && !q.data ? (
        <QueryError error={q.error} retry={() => q.refetch()} title="Couldn't load booking links" />
      ) : !q.data?.length ? (
        <p className="text-sm text-muted">No booking links yet.</p>
      ) : (
        <ul className="divide-y divide-border">
          {q.data.map((b) => (
            <li key={b.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate font-medium">{b.title}</span>
                  <Badge tone={b.enabled ? "success" : "neutral"}>{b.enabled ? "Active" : "Paused"}</Badge>
                </div>
                <div className="text-xs text-muted">
                  {b.duration_min} min · {b.location} · {b.bookings_count} booking{b.bookings_count === 1 ? "" : "s"}
                </div>
              </div>
              {canEdit && (
                <div className="flex shrink-0 gap-1">
                  <Button size="sm" variant="ghost" onClick={() => toggle.mutate({ id: b.id, enabled: !b.enabled })}>
                    {b.enabled ? "Pause" : "Enable"}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-danger"
                    onClick={async () =>
                      (await confirm({ title: `Delete "${b.title}"?`, body: "Existing contacts and meeting logs stay intact.", action: "Delete", danger: true })) &&
                      remove.mutate(b.id)
                    }
                  >
                    Delete
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      <Dialog open={open} onClose={() => setOpen(false)} title="New meeting booking link">
        <form
          className="space-y-3"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (title.trim() && endHour > startHour && !create.isPending) create.mutate();
          }}
        >
          <Field label="Meeting title" error={errs.title}>
            {(p) => <Input {...p} required maxLength={100} value={title} onChange={(e) => setTitle(e.target.value)} />}
          </Field>
          <Field label="Description (optional)" error={errs.description}>
            {(p) => <Input {...p} maxLength={400} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Quick walkthrough of your workflow" />}
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Duration (minutes)" error={errs.duration_min}>
              {(p) => (
                <Select {...p} value={String(duration)} onChange={(e) => setDuration(Number(e.target.value))}>
                  <option value="15">15 min</option>
                  <option value="30">30 min</option>
                  <option value="45">45 min</option>
                  <option value="60">60 min</option>
                </Select>
              )}
            </Field>
            <Field label="Location or call link" error={errs.location}>
              {(p) => <Input {...p} maxLength={160} value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Zoom / Google Meet / Phone" />}
            </Field>
          </div>
          <div>
            <span className="mb-1 block text-xs font-medium text-muted">Available days (UTC)</span>
            <div className="flex flex-wrap gap-1.5">
              {DAY_LABELS.map((lbl, idx) => (
                <button
                  key={lbl}
                  type="button"
                  onClick={() => toggleDay(idx)}
                  className={cx(
                    "rounded-md border px-2.5 py-1 text-xs font-medium",
                    days.includes(idx) ? "border-accent bg-accent-soft text-accent" : "border-border text-muted",
                  )}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Start hour (UTC, 0–23)" error={errs.start_hour}>
              {(p) => <Input {...p} type="number" min={0} max={22} value={startHour} onChange={(e) => setStartHour(Number(e.target.value) || 0)} />}
            </Field>
            <Field label="End hour (UTC, 1–24)" error={errs.end_hour}>
              {(p) => <Input {...p} type="number" min={1} max={24} value={endHour} onChange={(e) => setEndHour(Number(e.target.value) || 17)} />}
            </Field>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={createDeal} onChange={(e) => setCreateDeal(e.target.checked)} />
            Also create a new deal automatically when booked
          </label>
          {errs._ && (
            <p role="alert" className="text-sm text-danger">
              {errs._}
            </p>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={create.isPending} disabled={!title.trim() || endHour <= startHour}>
              Create link
            </Button>
          </div>
        </form>
      </Dialog>
    </Card>
  );
}

// ------------------------------------------------------------------ Slack & Microsoft Teams Alerts

interface ChatAlert {
  id: string;
  name: string;
  provider: "slack" | "teams";
  url: string;
  events: ChatAlertEvent[];
  enabled: boolean;
  last_status: number | null;
}

const EVENT_LABELS: Record<ChatAlertEvent, string> = {
  deal_won: "Deal won",
  quote_accepted: "Quote accepted",
  lead_submitted: "Web-to-lead submitted",
  booking_created: "Meeting booked",
};

export function ChatAlertsCard() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const key = ["w", wid, "chat-alerts"];
  const q = useQuery({ queryKey: key, queryFn: () => api<{ items: ChatAlert[] }>(`/w/${wid}/chat-alerts`).then((r) => r.items) });

  const [open, setOpen] = useState(false);
  const [name, setName] = useState("#sales-wins");
  const [provider, setProvider] = useState<"slack" | "teams">("slack");
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<ChatAlertEvent[]>(["deal_won", "quote_accepted"]);

  const [alertErrs, setAlertErrs] = useState<FieldErrors>({});
  const create = useMutation({
    mutationFn: () =>
      api(`/w/${wid}/chat-alerts`, {
        body: { name: name.trim(), provider, url: url.trim(), events, enabled: true },
      }),
    onSuccess: () => {
      setAlertErrs({});
      qc.invalidateQueries({ queryKey: key });
      setUrl("");
      setOpen(false);
      toast({ message: "Alert channel added", tone: "info" });
    },
    onError: (e) => setAlertErrs(fieldErrors(e, ["name", "provider", "url"], { events: "Notify on" })),
  });

  const testSend = useMutation({
    mutationFn: (id: string) => api<{ ok: boolean; status: number }>(`/w/${wid}/chat-alerts/${id}/test`, { method: "POST" }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: key });
      toast({ message: r.ok ? `Test delivered (HTTP ${r.status})` : `Delivery failed (HTTP ${r.status || "error"})`, tone: r.ok ? "info" : "error" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/chat-alerts/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key });
      toast({ message: "Alert deleted", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const toggleEvent = (ev: ChatAlertEvent) =>
    setEvents((prev) => (prev.includes(ev) ? (prev.length > 1 ? prev.filter((x) => x !== ev) : prev) : [...prev, ev]));

  return (
    <Card title="Slack & Microsoft Teams alerts" actions={<Button size="sm" onClick={() => setOpen(true)}>Add channel</Button>}>
      <p className="mb-3 text-sm text-muted">
        Post instant formatted notifications into Slack or Microsoft Teams when deals close, quotes are accepted, leads submit forms, or meetings are booked.
      </p>
      {q.isPending ? (
        <SkeletonList rows={2} />
      ) : q.error && !q.data ? (
        <QueryError error={q.error} retry={() => q.refetch()} title="Couldn't load chat alerts" />
      ) : !q.data?.length ? (
        <p className="text-sm text-muted">No chat alert channels connected yet.</p>
      ) : (
        <ul className="divide-y divide-border">
          {q.data.map((a) => (
            <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate font-medium">{a.name}</span>
                  <Badge tone="neutral">{a.provider === "slack" ? "Slack" : "Teams"}</Badge>
                  {a.last_status != null && (
                    <Badge tone={a.last_status >= 200 && a.last_status < 300 ? "success" : "danger"}>
                      HTTP {a.last_status || "ERR"}
                    </Badge>
                  )}
                </div>
                <div className="text-xs text-muted">{a.events.map((e) => EVENT_LABELS[e] ?? e).join(" · ")}</div>
              </div>
              <div className="flex shrink-0 gap-1">
                <Button size="sm" variant="ghost" loading={testSend.isPending} onClick={() => testSend.mutate(a.id)}>
                  Send test
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-danger"
                  onClick={async () =>
                    (await confirm({ title: `Remove "${a.name}"?`, body: "Clearline will stop posting alerts to this channel.", action: "Remove", danger: true })) &&
                    remove.mutate(a.id)
                  }
                >
                  Delete
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <Dialog open={open} onClose={() => setOpen(false)} title="Connect Slack or Teams webhook">
        <form
          className="space-y-3"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (name.trim() && url.trim() && events.length && !create.isPending) create.mutate();
          }}
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Channel label" error={alertErrs.name}>
              {(p) => <Input {...p} required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="#sales-wins" />}
            </Field>
            <Field label="Provider" error={alertErrs.provider}>
              {(p) => (
                <Select {...p} value={provider} onChange={(e) => setProvider(e.target.value as "slack" | "teams")}>
                  <option value="slack">Slack Incoming Webhook</option>
                  <option value="teams">Microsoft Teams Webhook</option>
                </Select>
              )}
            </Field>
          </div>
          <Field label="Incoming webhook URL (HTTPS)" error={alertErrs.url}>
            {(p) => <Input {...p} type="url" required value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://hooks.slack.com/services/..." />}
          </Field>
          <div>
            <span className="mb-1.5 block text-xs font-medium text-muted">Notify on</span>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {CHAT_ALERT_EVENTS.map((ev) => (
                <label key={ev} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={events.includes(ev)} onChange={() => toggleEvent(ev)} />
                  {EVENT_LABELS[ev]}
                </label>
              ))}
            </div>
          </div>
          {alertErrs._ && (
            <p role="alert" className="text-sm text-danger">
              {alertErrs._}
            </p>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={create.isPending} disabled={!name.trim() || !url.trim() || !events.length}>
              Connect channel
            </Button>
          </div>
        </form>
      </Dialog>
    </Card>
  );
}
