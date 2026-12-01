import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, Dialog, Field, Input, QueryError, Textarea, useConfirm, useCopy, useToast } from "../components/ui";
import { api } from "../lib/api";
import { invalidateRecords } from "../lib/hooks";

// ------------------------------------------------------------------ Email templates

interface EmailTemplate {
  id: string;
  name: string;
  subject: string;
  body: string;
}

export function EmailTemplatesCard() {
  const { wid, canEdit } = useWorkspace();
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
