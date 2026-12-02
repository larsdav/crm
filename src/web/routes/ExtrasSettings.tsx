import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MEMBER_PERMISSIONS, type MemberPermission, type MemberPermissions } from "../../shared/permissions";
import { type FormEvent, useState } from "react";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, cx, Dialog, Field, Input, QueryError, Select, Textarea, useConfirm, useCopy, useToast } from "../components/ui";
import { api } from "../lib/api";
import { dateTime, relative } from "../lib/format";
import { invalidateRecords, useCan, useMembers } from "../lib/hooks";

// ------------------------------------------------------------------ Email templates

interface EmailTemplate {
  id: string;
  name: string;
  subject: string;
  body: string;
}

export function EmailTemplatesCard() {
  const { wid, role } = useWorkspace();
  const canEdit = useCan(wid, role, "manage_automations") && role !== "viewer";
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const key = ["w", wid, "email-templates"];
  const q = useQuery({ queryKey: key, queryFn: () => api<{ items: EmailTemplate[] }>(`/w/${wid}/email-templates`).then((r) => r.items) });
  const [editing, setEditing] = useState<EmailTemplate | null>(null);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");

  const startNew = () => {
    setEditing(null);
    setName("");
    setSubject("");
    setBody("Hi {{first_name}},\n\n\n\nBest,\n{{sender_name}}");
    setOpen(true);
  };
  const startEdit = (t: EmailTemplate) => {
    setEditing(t);
    setName(t.name);
    setSubject(t.subject);
    setBody(t.body);
    setOpen(true);
  };

  const save = useMutation({
    mutationFn: () =>
      editing
        ? api(`/w/${wid}/email-templates/${editing.id}`, { method: "PUT", body: { name, subject, body } })
        : api(`/w/${wid}/email-templates`, { body: { name, subject, body } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key });
      setOpen(false);
      toast({ message: editing ? "Template updated" : "Template created", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/email-templates/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key });
      toast({ message: "Template deleted", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  return (
    <Card
      title="Email templates"
      actions={canEdit && <Button size="sm" onClick={startNew}>New template</Button>}
    >
      <p className="mb-3 text-sm text-muted">
        Reusable messages available inside Send email. Merge variables: <code className="rounded bg-surface-2 px-1 text-xs">{"{{first_name}}"}</code>,{" "}
        <code className="rounded bg-surface-2 px-1 text-xs">{"{{last_name}}"}</code>,{" "}
        <code className="rounded bg-surface-2 px-1 text-xs">{"{{company}}"}</code>,{" "}
        <code className="rounded bg-surface-2 px-1 text-xs">{"{{sender_name}}"}</code>.
      </p>
      {q.error ? (
        <QueryError error={q.error} retry={() => q.refetch()} />
      ) : !q.data?.length ? (
        <p className="text-sm text-muted">No templates yet.</p>
      ) : (
        <ul className="divide-y divide-border">
          {q.data.map((t) => (
            <li key={t.id} className="flex items-center justify-between gap-2 py-2.5 text-sm">
              <div className="min-w-0">
                <div className="truncate font-medium">{t.name}</div>
                <div className="truncate text-xs text-muted">{t.subject}</div>
              </div>
              {canEdit && (
                <div className="flex shrink-0 gap-1">
                  <Button size="sm" variant="ghost" onClick={() => startEdit(t)}>
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-danger"
                    onClick={async () =>
                      (await confirm({ title: `Delete "${t.name}"?`, body: "This template will be removed for everyone.", action: "Delete", danger: true })) &&
                      remove.mutate(t.id)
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
      <Dialog open={open} onClose={() => setOpen(false)} title={editing ? "Edit email template" : "New email template"}>
        <form
          className="space-y-3"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (name.trim() && subject.trim() && body.trim() && !save.isPending) save.mutate();
          }}
        >
          <Field label="Template name">
            {(p) => <Input {...p} autoFocus required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} placeholder="Post-demo follow-up" />}
          </Field>
          <Field label="Subject">
            {(p) => <Input {...p} required maxLength={300} value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Next steps for {{company}}" />}
          </Field>
          <Field label="Body">
            {(p) => <Textarea {...p} className="min-h-40" required value={body} onChange={(e) => setBody(e.target.value)} />}
          </Field>
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={save.isPending} disabled={!name.trim() || !subject.trim() || !body.trim()}>
              Save template
            </Button>
          </div>
        </form>
      </Dialog>
    </Card>
  );
}

// ------------------------------------------------------------------ Web-to-lead forms

interface LeadForm {
  id: string;
  name: string;
  token_preview: string;
  heading: string;
  description: string;
  create_deal: boolean;
  enabled: boolean;
  submissions: number;
}

export function LeadFormsCard() {
  const { wid, isAdmin } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const copy = useCopy();
  const confirm = useConfirm();
  const key = ["w", wid, "forms"];
  const q = useQuery({ queryKey: key, queryFn: () => api<{ items: LeadForm[] }>(`/w/${wid}/forms`).then((r) => r.items) });
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [heading, setHeading] = useState("Request a demo");
  const [description, setDescription] = useState("Tell us a little about your team and we'll reach out.");
  const [createDeal, setCreateDeal] = useState(true);
  const [created, setCreated] = useState<{ name: string; url: string; embed_html: string } | null>(null);

  const create = useMutation({
    mutationFn: () =>
      api<LeadForm & { url: string; embed_html: string }>(`/w/${wid}/forms`, {
        body: { name: name.trim(), heading: heading.trim() || "Get in touch", description: description.trim(), create_deal: createDeal },
      }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: key });
      setOpen(false);
      setName("");
      setCreated({ name: res.name, url: res.url, embed_html: res.embed_html });
      toast({ message: "Lead form created", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => api(`/w/${wid}/forms/${id}`, { method: "PATCH", body: { enabled } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/forms/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key });
      toast({ message: "Form deleted", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  return (
    <Card title="Web-to-lead forms" actions={isAdmin && <Button size="sm" onClick={() => setOpen(true)}>New form</Button>}>
      <p className="mb-3 text-sm text-muted">
        Hosted &amp; embeddable capture forms that create (or dedupe) a person and company, optionally open a deal, and log the inquiry to their timeline.
      </p>
      {created && (
        <div className="mb-4 space-y-2 rounded-lg border border-accent/40 bg-accent-soft/40 p-3 text-xs">
          <div className="flex items-center justify-between">
            <strong className="text-fg">Share &amp; embed &ldquo;{created.name}&rdquo; (save this URL now — tokens aren&apos;t shown again)</strong>
            <button type="button" className="text-muted hover:text-fg" onClick={() => setCreated(null)}>
              ✕
            </button>
          </div>
          <div className="flex gap-2">
            <Input readOnly value={created.url} aria-label="Hosted form URL" onFocus={(e) => e.target.select()} />
            <Button size="sm" onClick={() => copy(created.url, "Form URL copied")}>
              Copy URL
            </Button>
          </div>
          <div className="flex gap-2">
            <Input readOnly value={created.embed_html} aria-label="Embed snippet" onFocus={(e) => e.target.select()} />
            <Button size="sm" onClick={() => copy(created.embed_html, "Embed snippet copied")}>
              Copy embed
            </Button>
          </div>
        </div>
      )}
      {q.error ? (
        <QueryError error={q.error} retry={() => q.refetch()} />
      ) : !q.data?.length ? (
        <p className="text-sm text-muted">No lead forms yet.</p>
      ) : (
        <ul className="divide-y divide-border">
          {q.data.map((f) => (
            <li key={f.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{f.name}</span>
                  <Badge tone={f.enabled ? "success" : "neutral"}>{f.enabled ? "Active" : "Paused"}</Badge>
                </div>
                <div className="text-xs text-muted">
                  {f.submissions} submission{f.submissions === 1 ? "" : "s"} · {f.create_deal ? "Creates deal" : "Contacts only"} · token {f.token_preview}…
                </div>
              </div>
              {isAdmin && (
                <div className="flex shrink-0 gap-1">
                  <Button size="sm" variant="ghost" onClick={() => toggle.mutate({ id: f.id, enabled: !f.enabled })}>
                    {f.enabled ? "Pause" : "Enable"}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-danger"
                    onClick={async () =>
                      (await confirm({ title: `Delete form "${f.name}"?`, body: "Existing leads are kept, but the form link will stop working.", action: "Delete form", danger: true })) &&
                      remove.mutate(f.id)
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
      <Dialog open={open} onClose={() => setOpen(false)} title="Create web-to-lead form">
        <form
          className="space-y-3"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (name.trim() && !create.isPending) create.mutate();
          }}
        >
          <Field label="Internal name">
            {(p) => <Input {...p} autoFocus required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} placeholder="Website Contact Form" />}
          </Field>
          <Field label="Public heading">
            {(p) => <Input {...p} maxLength={140} value={heading} onChange={(e) => setHeading(e.target.value)} />}
          </Field>
          <Field label="Public description">
            {(p) => <Textarea {...p} rows={2} maxLength={500} value={description} onChange={(e) => setDescription(e.target.value)} />}
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" className="accent-accent" checked={createDeal} onChange={(e) => setCreateDeal(e.target.checked)} />
            Automatically open a deal in the default pipeline
          </label>
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={create.isPending} disabled={!name.trim()}>
              Create form
            </Button>
          </div>
        </form>
      </Dialog>
    </Card>
  );
}

// ------------------------------------------------------------------ Private calendar feed (.ics)

export function CalendarFeedCard() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const copy = useCopy();
  const key = ["w", wid, "calendar-feed"];
  const q = useQuery({ queryKey: key, queryFn: () => api<{ enabled: boolean }>(`/w/${wid}/calendar-feed`) });
  const [feedUrl, setFeedUrl] = useState<string | null>(null);

  const generate = useMutation({
    mutationFn: () => api<{ enabled: boolean; url: string }>(`/w/${wid}/calendar-feed`, { method: "POST" }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: key });
      setFeedUrl(r.url);
      toast({ message: "Calendar feed link ready", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const revoke = useMutation({
    mutationFn: () => api(`/w/${wid}/calendar-feed`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key });
      setFeedUrl(null);
      toast({ message: "Calendar feed revoked", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  return (
    <Card title="Calendar feed (.ics)">
      <p className="mb-3 text-sm text-muted">
        Subscribe to your open tasks and upcoming deal close dates in Google Calendar, Apple Calendar, or Outlook using a private URL.
      </p>
      {feedUrl && (
        <div className="mb-3 flex gap-2">
          <Input readOnly value={feedUrl} aria-label="Private calendar feed URL" onFocus={(e) => e.target.select()} />
          <Button onClick={() => copy(feedUrl, "Calendar URL copied")}>Copy</Button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant={q.data?.enabled ? "secondary" : "primary"} loading={generate.isPending} onClick={() => generate.mutate()}>
          {q.data?.enabled ? "Rotate feed URL" : "Generate private feed URL"}
        </Button>
        {q.data?.enabled && (
          <Button variant="ghost" className="text-danger" loading={revoke.isPending} onClick={() => revoke.mutate()}>
            Revoke feed
          </Button>
        )}
      </div>
      {q.data?.enabled && !feedUrl && (
        <p className="mt-2 text-xs text-muted">Your feed is active. Click &ldquo;Rotate feed URL&rdquo; if you need a new link (this invalidates the old one).</p>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ Sample data

export function SampleDataCard() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const key = ["w", wid, "sample-data"];
  const q = useQuery({ queryKey: key, queryFn: () => api<{ has_sample_data: boolean }>(`/w/${wid}/sample-data`) });

  const seed = useMutation({
    mutationFn: () => api<{ created: number }>(`/w/${wid}/sample-data`, { method: "POST" }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: key });
      invalidateRecords(qc, wid);
      toast({ message: `Loaded ${r.created} sample records`, tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const clear = useMutation({
    mutationFn: () => api<{ removed: number }>(`/w/${wid}/sample-data`, { method: "DELETE" }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: key });
      invalidateRecords(qc, wid);
      toast({ message: `Cleared ${r.removed} sample records`, tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  return (
    <Card title="Sample workspace data">
      <p className="mb-3 text-sm text-muted">
        Load a realistic set of sample companies, contacts, buying committees, deals, quotes, tasks, and templates — or clear only the sample records in
        one click without touching anything you created.
      </p>
      {q.data?.has_sample_data ? (
        <Button variant="danger" loading={clear.isPending} onClick={() => clear.mutate()}>
          Clear sample data
        </Button>
      ) : (
        <Button loading={seed.isPending} onClick={() => seed.mutate()}>
          Load sample data
        </Button>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ Follow-up sequences

interface SequenceStep {
  delay_days: number;
  subject: string;
  body: string;
}

interface Sequence {
  id: string;
  name: string;
  steps: SequenceStep[];
  enabled: boolean;
  auto_send?: boolean;
  weekdays_only?: boolean;
  send_start_hour?: number;
  send_end_hour?: number;
  timezone?: string;
  active_count: number;
}

const DEFAULT_STEPS: SequenceStep[] = [
  { delay_days: 0, subject: "Quick question for {{company}}", body: "Hi {{first_name}},\n\nWanted to follow up on our conversation.\n\nBest,\n{{sender_name}}" },
  { delay_days: 3, subject: "Re: Quick question for {{company}}", body: "Hi {{first_name}},\n\nJust bumping this to the top of your inbox in case it got buried.\n\nBest,\n{{sender_name}}" },
];

export function SequencesCard() {
  const { wid, role } = useWorkspace();
  const canEdit = useCan(wid, role, "manage_automations") && role !== "viewer";
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const key = ["w", wid, "sequences"];
  const q = useQuery({ queryKey: key, queryFn: () => api<{ items: Sequence[] }>(`/w/${wid}/sequences`).then((r) => r.items) });
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Sequence | null>(null);
  const [name, setName] = useState("");
  const [steps, setSteps] = useState<SequenceStep[]>(DEFAULT_STEPS);
  const [autoSend, setAutoSend] = useState(false);
  const [weekdaysOnly, setWeekdaysOnly] = useState(true);
  const [startHour, setStartHour] = useState(9);
  const [endHour, setEndHour] = useState(17);
  const [timezone, setTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");

  const startNew = () => {
    setEditing(null);
    setName("");
    setSteps(DEFAULT_STEPS.map((s) => ({ ...s })));
    setAutoSend(false);
    setWeekdaysOnly(true);
    setStartHour(9);
    setEndHour(17);
    setTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
    setOpen(true);
  };

  const startEdit = (seq: Sequence) => {
    setEditing(seq);
    setName(seq.name);
    setSteps(seq.steps.map((s) => ({ ...s })));
    setAutoSend(Boolean(seq.auto_send));
    setWeekdaysOnly(seq.weekdays_only !== false);
    setStartHour(seq.send_start_hour ?? 9);
    setEndHour(seq.send_end_hour ?? 17);
    setTimezone(seq.timezone || "UTC");
    setOpen(true);
  };

  const save = useMutation({
    mutationFn: () => {
      const payload = {
        name: name.trim(),
        steps,
        auto_send: autoSend,
        weekdays_only: weekdaysOnly,
        send_start_hour: startHour,
        send_end_hour: endHour,
        timezone: timezone.trim() || "UTC",
      };
      return editing
        ? api(`/w/${wid}/sequences/${editing.id}`, { method: "PATCH", body: payload })
        : api(`/w/${wid}/sequences`, { body: { ...payload, enabled: true } });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key });
      setOpen(false);
      toast({ message: editing ? "Sequence updated" : "Sequence created", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => api(`/w/${wid}/sequences/${id}`, { method: "PATCH", body: { enabled } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/sequences/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key });
      toast({ message: "Sequence deleted", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const updateStep = (idx: number, patch: Partial<SequenceStep>) => {
    setSteps((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  };

  const canSubmit = name.trim().length > 0 && steps.length > 0 && steps.every((s) => s.subject.trim() && s.body.trim());

  return (
    <Card title="Follow-up sequences" actions={canEdit && <Button size="sm" onClick={startNew}>New sequence</Button>}>
      <p className="mb-3 text-sm text-muted">
        Multi-step email cadences you can enroll contacts in from their record page. Sequences pause automatically as soon as the contact replies.
      </p>
      {q.error ? (
        <QueryError error={q.error} retry={() => q.refetch()} />
      ) : !q.data?.length ? (
        <p className="text-sm text-muted">No sequences yet.</p>
      ) : (
        <ul className="divide-y divide-border">
          {q.data.map((seq) => (
            <li key={seq.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate font-medium">{seq.name}</span>
                  <Badge tone={seq.enabled ? "success" : "neutral"}>{seq.enabled ? "Active" : "Paused"}</Badge>
                  {seq.auto_send && <Badge tone="accent">Auto-send</Badge>}
                </div>
                <div className="text-xs text-muted">
                  {seq.steps.length} step{seq.steps.length === 1 ? "" : "s"} · {seq.active_count} active enrollment{seq.active_count === 1 ? "" : "s"}
                  {seq.auto_send && ` · ${seq.send_start_hour ?? 9}:00–${seq.send_end_hour ?? 17}:00 ${seq.timezone || "UTC"}`}
                </div>
              </div>
              {canEdit && (
                <div className="flex shrink-0 gap-1">
                  <Button size="sm" variant="ghost" onClick={() => startEdit(seq)}>
                    Edit
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => toggle.mutate({ id: seq.id, enabled: !seq.enabled })}>
                    {seq.enabled ? "Pause" : "Enable"}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-danger"
                    onClick={async () =>
                      (await confirm({
                        title: `Delete sequence "${seq.name}"?`,
                        body: "Active enrollments in this sequence will be removed.",
                        action: "Delete sequence",
                        danger: true,
                      })) && remove.mutate(seq.id)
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
      <Dialog open={open} onClose={() => setOpen(false)} title={editing ? "Edit follow-up sequence" : "New follow-up sequence"}>
        <form
          className="space-y-4"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (canSubmit && !save.isPending) save.mutate();
          }}
        >
          <Field label="Sequence name">
            {(p) => <Input {...p} autoFocus required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} placeholder="Inbound demo follow-up" />}
          </Field>
          <div className="space-y-2.5 rounded-lg border border-border bg-surface/60 p-3">
            <label className="flex items-center gap-2 text-sm font-medium">
              <input type="checkbox" checked={autoSend} onChange={(e) => setAutoSend(e.target.checked)} />
              Automatically send due steps on schedule
            </label>
            {autoSend && (
              <div className="space-y-2 pt-1">
                <label className="flex items-center gap-2 text-xs text-muted">
                  <input type="checkbox" checked={weekdaysOnly} onChange={(e) => setWeekdaysOnly(e.target.checked)} />
                  Weekdays only (Mon–Fri)
                </label>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <Field label="From hour">
                    {(p) => <Input {...p} type="number" min={0} max={22} value={startHour} onChange={(e) => setStartHour(Number(e.target.value) || 0)} />}
                  </Field>
                  <Field label="To hour">
                    {(p) => <Input {...p} type="number" min={1} max={24} value={endHour} onChange={(e) => setEndHour(Number(e.target.value) || 17)} />}
                  </Field>
                  <Field label="Timezone">
                    {(p) => <Input {...p} maxLength={60} value={timezone} onChange={(e) => setTimezone(e.target.value)} placeholder="America/New_York" />}
                  </Field>
                </div>
              </div>
            )}
          </div>
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted">Steps ({steps.length}/10)</span>
              {steps.length < 10 && (
                <Button
                  size="sm"
                  type="button"
                  onClick={() => setSteps((s) => [...s, { delay_days: 3, subject: "Following up", body: "Hi {{first_name}},\n\n" }])}
                >
                  + Add step
                </Button>
              )}
            </div>
            {steps.map((step, i) => (
              <div key={i} className="space-y-2 rounded-lg border border-border bg-surface p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold">Step {i + 1}</span>
                  <div className="flex items-center gap-2">
                    <label className="flex items-center gap-1.5 text-xs text-muted">
                      Delay (days)
                      <Input
                        type="number"
                        min={0}
                        max={90}
                        className="h-7 w-16 text-xs"
                        value={step.delay_days}
                        onChange={(e) => updateStep(i, { delay_days: Math.max(0, Math.min(90, Number(e.target.value) || 0)) })}
                      />
                    </label>
                    {steps.length > 1 && (
                      <button
                        type="button"
                        className="text-xs text-muted hover:text-danger"
                        onClick={() => setSteps((prev) => prev.filter((_, idx) => idx !== i))}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
                <Input
                  aria-label={`Step ${i + 1} subject`}
                  placeholder="Subject"
                  maxLength={300}
                  value={step.subject}
                  onChange={(e) => updateStep(i, { subject: e.target.value })}
                />
                <Textarea
                  aria-label={`Step ${i + 1} body`}
                  rows={3}
                  placeholder="Body (supports {{first_name}}, {{company}}, {{sender_name}})"
                  value={step.body}
                  onChange={(e) => updateStep(i, { body: e.target.value })}
                />
              </div>
            ))}
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={save.isPending} disabled={!canSubmit}>
              Save sequence
            </Button>
          </div>
        </form>
      </Dialog>
    </Card>
  );
}

// ------------------------------------------------------------------ Security & Audit Log

interface AuditEvent {
  seq: number;
  type: string;
  object_type: string;
  object_id: string | null;
  actor_id: string | null;
  data: Record<string, unknown>;
  at: number;
}

const EVENT_LABELS: Record<string, string> = {
  member_invited: "Invited a member",
  member_role_changed: "Changed a member's role",
  member_removed: "Removed a member",
  ownership_transferred: "Transferred ownership",
  api_key_created: "Created an API key",
  api_key_revoked: "Revoked an API key",
  csv_exported: "Exported a CSV",
  privacy_exported: "Exported a person's data",
  privacy_erased: "Erased a person",
  rewound: "Rewound the workspace",
  member_permissions_changed: "Changed member permissions",
  visibility_mode_changed: "Changed record visibility",
  sso_configured: "Set up single sign-on",
  sso_removed: "Removed single sign-on",
  trash_emptied: "Emptied the trash",
  permanently_deleted: "Permanently deleted a record",
  created: "Created",
  updated: "Updated",
  deleted: "Deleted",
  restored: "Restored",
  stage_changed: "Moved a deal",
  merged: "Merged duplicates",
  sequence_enrolled: "Enrolled in a sequence",
};
const OBJECT_LABELS: Record<string, string> = {
  people: "person",
  companies: "company",
  deals: "deal",
  tasks: "task",
  records: "record",
  activities: "activity",
  quotes: "quote",
  webhooks: "webhook",
  automations: "automation",
  members: "member",
  workspace: "workspace",
};

/** A short line saying what changed: "stage, amount" for updates; the key details otherwise. */
function auditDetail(e: AuditEvent): string {
  const d = e.data ?? {};
  if (e.type === "updated") return Object.keys(d).join(", ");
  for (const k of ["email", "name", "role", "visibility_mode", "rows"]) if (d[k] !== undefined && typeof d[k] !== "object") return `${k === "rows" ? "rows: " : ""}${String(d[k])}`;
  const keys = Object.keys(d);
  return keys.length ? keys.map((k) => `${k}: ${typeof d[k] === "object" ? "…" : String(d[k])}`).join(", ").slice(0, 120) : "";
}

/** The audit log: filtered and paged on the server, downloadable as CSV. Admins only. */
export function AuditLogCard() {
  const { wid } = useWorkspace();
  const members = useMembers(wid);
  const [security, setSecurity] = useState(true);
  const [actor, setActor] = useState("");
  const [objectType, setObjectType] = useState("");
  const [days, setDays] = useState("30");
  const params = new URLSearchParams(
    Object.entries({
      security: security ? "1" : "",
      actor_id: actor,
      object_type: objectType,
      from: days ? String(Date.now() - Number(days) * 86_400_000 - ((Date.now() % 3_600_000) as number)) : "",
    }).filter(([, v]) => v) as [string, string][],
  );
  const q = useInfiniteQuery({
    queryKey: ["w", wid, "audit", params.toString()],
    queryFn: ({ pageParam }) =>
      api<{ items: AuditEvent[]; next_before: number | null }>(`/w/${wid}/audit?${params}${pageParam ? `&before=${pageParam}` : ""}`),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next_before ?? undefined,
  });
  const events = q.data?.pages.flatMap((p) => p.items) ?? [];

  const actorLabel = (uid: string | null) => {
    if (!uid) return "System";
    if (uid.startsWith("apikey:")) return "API key";
    if (uid.startsWith("automation:")) return "Automation";
    const m = members.data?.members.find((x) => x.id === uid);
    return m ? (m.name ?? m.email) : "Former member";
  };

  return (
    <Card
      title="Audit log"
      actions={
        <a className="inline-flex h-8 items-center rounded-md border border-border px-2.5 text-xs font-medium hover:bg-surface-2" href={`/api/w/${wid}/audit?${params}&format=csv`}>
          Download CSV
        </a>
      }
    >
      <p className="mb-3 text-sm text-muted">Who did what, and when. Kept for two years; it can't be edited.</p>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Which events" className="flex rounded-md border border-border p-0.5 text-xs">
          {([true, false] as const).map((sec) => (
            <button
              key={String(sec)}
              type="button"
              aria-pressed={security === sec}
              onClick={() => setSecurity(sec)}
              className={cx("rounded px-2.5 py-1", security === sec ? "bg-accent-soft text-accent" : "text-muted hover:text-fg")}
            >
              {sec ? "Security & admin" : "Everything"}
            </button>
          ))}
        </div>
        <Select aria-label="By person" className="w-44" value={actor} onChange={(e) => setActor(e.target.value)}>
          <option value="">Anyone</option>
          {members.data?.members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name ?? m.email}
            </option>
          ))}
        </Select>
        {!security && (
          <Select aria-label="Type of record" className="w-36" value={objectType} onChange={(e) => setObjectType(e.target.value)}>
            <option value="">Any record</option>
            {["people", "companies", "deals", "tasks", "records", "quotes", "activities"].map((t) => (
              <option key={t} value={t}>
                {t === "records" ? "Custom records" : t.charAt(0).toUpperCase() + t.slice(1)}
              </option>
            ))}
          </Select>
        )}
        <Select aria-label="Period" className="w-36" value={days} onChange={(e) => setDays(e.target.value)}>
          <option value="1">Last 24 hours</option>
          <option value="7">Last 7 days</option>
          <option value="30">Last 30 days</option>
          <option value="365">Last year</option>
          <option value="">All time</option>
        </Select>
      </div>
      {q.error ? (
        <QueryError error={q.error} retry={() => q.refetch()} title="Couldn't load the audit log" />
      ) : q.isLoading ? (
        <p className="text-sm text-muted">Loading…</p>
      ) : events.length === 0 ? (
        <p className="text-sm text-muted">Nothing matches these filters.</p>
      ) : (
        <>
          <ul className="max-h-[28rem] divide-y divide-border overflow-y-auto text-sm">
            {events.map((e) => (
              <li key={e.seq} className="flex flex-wrap items-start justify-between gap-2 py-2">
                <div className="min-w-0">
                  <span className="font-medium">
                    {EVENT_LABELS[e.type] ?? e.type.replace(/_/g, " ")}
                    {["created", "updated", "deleted", "restored"].includes(e.type) && ` ${OBJECT_LABELS[e.object_type] ?? e.object_type}`}
                  </span>
                  <div className="text-xs text-muted">
                    {actorLabel(e.actor_id)}
                    {auditDetail(e) && ` · ${auditDetail(e)}`}
                  </div>
                </div>
                <time className="shrink-0 text-xs text-muted" dateTime={new Date(e.at).toISOString()} title={dateTime(e.at)}>
                  {relative(e.at)}
                </time>
              </li>
            ))}
          </ul>
          {q.hasNextPage && (
            <Button size="sm" className="mt-2" loading={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>
              Show older
            </Button>
          )}
        </>
      )}
    </Card>
  );
}

/** What members may do; admins and owners always can. */
export function MemberPermissionsCard() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ["w", wid, "member-permissions"], queryFn: () => api<MemberPermissions>(`/w/${wid}/member-permissions`) });
  const save = useMutation({
    mutationFn: (patch: Partial<MemberPermissions>) => api<MemberPermissions>(`/w/${wid}/member-permissions`, { method: "PUT", body: patch }),
    onSuccess: (data) => {
      qc.setQueryData(["w", wid, "member-permissions"], data);
      void qc.invalidateQueries({ queryKey: ["w", wid, "audit"] });
      toast({ message: "Member permissions saved", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  return (
    <Card title="Member permissions">
      <p className="mb-3 text-sm text-muted">What people with the Member role can do. Admins and owners can always do everything; viewers can only look.</p>
      {q.error ? (
        <QueryError error={q.error} retry={() => q.refetch()} title="Couldn't load member permissions" />
      ) : (
        <ul className="space-y-2">
          {(Object.keys(MEMBER_PERMISSIONS) as MemberPermission[]).map((k) => (
            <li key={k}>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="size-4 accent-[var(--color-accent)]"
                  checked={q.data?.[k] ?? true}
                  disabled={!q.data || save.isPending}
                  onChange={(e) => save.mutate({ [k]: e.target.checked })}
                />
                {MEMBER_PERMISSIONS[k]}
              </label>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
