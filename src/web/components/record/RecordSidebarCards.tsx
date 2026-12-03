import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { RecordPicker } from "../RecordForms";
import { Badge, Button, Card, Select, TypeToConfirm, useToast } from "../ui";
import { api, type Rec } from "../../lib/api";
import { personName } from "../../lib/format";
import { invalidateRecords } from "../../lib/hooks";

export type RecordType = "people" | "companies" | "deals" | "records";

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

interface DealPlaybookData {
  deal_id: string;
  stage_id: string;
  stage_name: string;
  guidance: string;
  items: { id: string; label: string; required: boolean; checked: boolean }[];
  completed: number;
  total: number;
}

export function DealPlaybookCard({ wid, dealId, stageId, canEdit }: { wid: string; dealId: string; stageId: string; canEdit: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({
    queryKey: ["w", wid, "deal-playbook", dealId, stageId],
    queryFn: () => api<DealPlaybookData>(`/w/${wid}/deals/${dealId}/playbook`),
    enabled: Boolean(stageId),
  });
  const toggle = useMutation({
    mutationFn: ({ itemId, checked }: { itemId: string; checked: boolean }) =>
      api<DealPlaybookData>(`/w/${wid}/deals/${dealId}/playbook/toggle`, {
        body: { stage_id: q.data!.stage_id, item_id: itemId, checked },
      }),
    onSuccess: (updated) => qc.setQueryData(["w", wid, "deal-playbook", dealId, stageId], updated),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  if (!q.data || (!q.data.guidance && q.data.items.length === 0)) return null;

  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          <span>Stage playbook</span>
          {q.data.total > 0 && (
            <Badge tone={q.data.completed === q.data.total ? "success" : "neutral"}>
              {q.data.completed}/{q.data.total}
            </Badge>
          )}
        </span>
      }
    >
      {q.data.guidance && <p className="mb-3 whitespace-pre-line rounded-md bg-surface p-2.5 text-xs leading-relaxed text-muted">{q.data.guidance}</p>}
      {q.data.items.length > 0 && (
        <ul className="space-y-1.5">
          {q.data.items.map((it) => (
            <li key={it.id}>
              <label className="flex cursor-pointer items-start gap-2 rounded px-1 py-0.5 text-sm hover:bg-surface-2">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={it.checked}
                  disabled={!canEdit || toggle.isPending}
                  onChange={(e) => toggle.mutate({ itemId: it.id, checked: e.target.checked })}
                />
                <span className={it.checked ? "text-muted line-through" : ""}>
                  {it.label}
                  {it.required && !it.checked && <span className="ml-1 text-xs font-medium text-danger">*</span>}
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

const CONTACT_ROLES = ["Champion", "Decision Maker", "Technical", "Finance", "Influencer", "Legal"] as const;

export function DealContactsCard({ wid, dealId, items, canEdit }: { wid: string; dealId: string; items: Rec[]; canEdit: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [personId, setPersonId] = useState<string | null>(null);
  const [role, setRole] = useState("Champion");

  const add = useMutation({
    mutationFn: () => api(`/w/${wid}/deals/${dealId}/contacts`, { body: { person_id: personId, role: role.trim() } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["w", wid, "deals", dealId] });
      setPersonId(null);
      setAdding(false);
      toast({ message: "Contact added to buying committee", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const remove = useMutation({
    mutationFn: (pid: string) => api(`/w/${wid}/deals/${dealId}/contacts/${pid}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["w", wid, "deals", dealId] }),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  return (
    <Card
      title={`Buying committee (${items.length})`}
      actions={canEdit && <Button size="sm" onClick={() => setAdding((v) => !v)}>{adding ? "Close" : "Add"}</Button>}
    >
      {adding && canEdit && (
        <div className="mb-3 space-y-2 rounded-md border border-border bg-surface p-2.5">
          <RecordPicker wid={wid} type="people" value={personId} onChange={setPersonId} />
          <div className="flex items-center gap-2">
            <Select aria-label="Buying role" className="h-8 flex-1 text-xs" value={role} onChange={(e) => setRole(e.target.value)}>
              {CONTACT_ROLES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </Select>
            <Button size="sm" variant="primary" disabled={!personId} loading={add.isPending} onClick={() => add.mutate()}>
              Save
            </Button>
          </div>
        </div>
      )}
      {items.length === 0 ? (
        <p className="text-sm text-muted">Add champions, technical evaluators, or finance approvers involved in this deal.</p>
      ) : (
        <ul className="space-y-2">
          {items.map((c) => (
            <li key={c.id} className="flex items-start justify-between gap-2 text-sm">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Link to="/w/$wid/$type/$id" params={{ wid, type: "people", id: c.id }} className="font-medium hover:underline">
                    {personName(c)}
                  </Link>
                  {Boolean(c.role) && <Badge>{String(c.role)}</Badge>}
                </div>
                {(Boolean(c.title) || Boolean(c.email)) && (
                  <p className="truncate text-xs text-muted">{[c.title, c.email].filter(Boolean).join(" · ")}</p>
                )}
              </div>
              {canEdit && (
                <button
                  type="button"
                  aria-label={`Remove ${personName(c)}`}
                  className="shrink-0 text-xs text-muted hover:text-danger"
                  onClick={() => remove.mutate(c.id)}
                >
                  ✕
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export function PersonSequencesCard({ wid, personId, hasEmail, canEdit }: { wid: string; personId: string; hasEmail: boolean; canEdit: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [picking, setPicking] = useState(false);
  const [seqId, setSeqId] = useState("");
  const enrollKey = ["w", wid, "people", personId, "enrollments"];

  interface Enrollment {
    id: string;
    sequence_id: string;
    sequence_name: string;
    current_step: number;
    total_steps: number;
    next_step: { delay_days: number; subject: string } | null;
    next_run_at: number | null;
    status: "active" | "paused" | "replied" | "completed";
  }

  const enrollments = useQuery({
    queryKey: enrollKey,
    queryFn: () => api<{ items: Enrollment[] }>(`/w/${wid}/people/${personId}/enrollments`).then((r) => r.items),
  });
  const sequences = useQuery({
    queryKey: ["w", wid, "sequences"],
    queryFn: () => api<{ items: { id: string; name: string; enabled: boolean }[] }>(`/w/${wid}/sequences`).then((r) => r.items),
    enabled: picking,
  });

  const enroll = useMutation({
    mutationFn: () => api(`/w/${wid}/sequences/${seqId}/enroll`, { body: { person_id: personId } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: enrollKey });
      setPicking(false);
      setSeqId("");
      toast({ message: "Enrolled in sequence", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const sendNext = useMutation({
    mutationFn: (eid: string) => api(`/w/${wid}/sequences/enrollments/${eid}/send-next`, { method: "POST" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: enrollKey });
      invalidateRecords(qc, wid, "activities");
      toast({ message: "Sequence step sent and logged", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const toggleStatus = useMutation({
    mutationFn: ({ eid, status }: { eid: string; status: "active" | "paused" }) =>
      api(`/w/${wid}/sequences/enrollments/${eid}`, { method: "PATCH", body: { status } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: enrollKey }),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const tone = (s: Enrollment["status"]) => (s === "active" ? "accent" : s === "replied" || s === "completed" ? "success" : "neutral");

  return (
    <Card
      title="Sequences"
      actions={
        canEdit && hasEmail && (
          <Button size="sm" onClick={() => setPicking((v) => !v)}>
            {picking ? "Close" : "Enroll"}
          </Button>
        )
      }
    >
      {picking && canEdit && (
        <div className="mb-3 flex items-center gap-2">
          <Select aria-label="Choose sequence" className="h-8 flex-1 text-xs" value={seqId} onChange={(e) => setSeqId(e.target.value)}>
            <option value="">Choose a sequence…</option>
            {(sequences.data ?? [])
              .filter((s) => s.enabled)
              .map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
          </Select>
          <Button size="sm" variant="primary" disabled={!seqId} loading={enroll.isPending} onClick={() => enroll.mutate()}>
            Start
          </Button>
        </div>
      )}
      {!enrollments.data?.length ? (
        <p className="text-sm text-muted">
          {hasEmail
            ? "Enroll this contact in a multi-step follow-up sequence. Auto-pauses if they reply."
            : "Add an email address to enroll this contact in a follow-up sequence."}
        </p>
      ) : (
        <ul className="space-y-2.5 text-sm">
          {enrollments.data.map((e) => (
            <li key={e.id} className="rounded-md border border-border bg-surface p-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium">{e.sequence_name}</span>
                <Badge tone={tone(e.status)}>{e.status}</Badge>
              </div>
              <p className="mt-0.5 text-xs text-muted">
                Step {Math.min(e.current_step, e.total_steps)} of {e.total_steps}
                {e.status === "active" && e.next_step ? ` · Next: ${e.next_step.subject}` : ""}
              </p>
              {canEdit && (e.status === "active" || e.status === "paused") && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {e.status === "active" && e.next_step && (
                    <Button
                      size="sm"
                      variant="primary"
                      loading={sendNext.isPending && sendNext.variables === e.id}
                      onClick={() => sendNext.mutate(e.id)}
                    >
                      Send step {e.current_step + 1}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => toggleStatus.mutate({ eid: e.id, status: e.status === "active" ? "paused" : "active" })}
                  >
                    {e.status === "active" ? "Pause" : "Resume"}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export function AttachmentsCard({
  wid,
  type,
  id,
  items,
  canEdit,
  canDelete = canEdit,
}: {
  wid: string;
  type: RecordType;
  id: string;
  items: Rec[];
  canEdit: boolean;
  canDelete?: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const usage = useQuery({
    queryKey: ["w", wid, "attachments-usage"],
    queryFn: () => api<{ used_bytes: number; quota_bytes: number; count: number }>(`/w/${wid}/attachments/usage`),
    staleTime: 60_000,
  });

  const upload = useMutation({
    mutationFn: async (file: File) => {
      if (file.size > 10 * 1024 * 1024) throw new Error("File exceeds the 10 MB limit");
      const form = new FormData();
      form.append("file", file);
      const res = await fetch(`/api/w/${wid}/${type}/${id}/attachments`, { method: "POST", body: form, credentials: "same-origin" });
      if (!res.ok) {
        const d = await res.json().catch(() => null);
        throw new Error(d?.detail ?? `Upload failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["w", wid, type, id] });
      qc.invalidateQueries({ queryKey: ["w", wid, "attachments-usage"] });
      toast({ message: "File attached", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const remove = useMutation({
    mutationFn: (aid: string) => api(`/w/${wid}/attachments/${aid}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["w", wid, type, id] });
      qc.invalidateQueries({ queryKey: ["w", wid, "attachments-usage"] });
      toast({ message: "File removed", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  return (
    <Card
      title={`Files (${items.length})`}
      actions={
        canEdit && (
          <>
            <input
              ref={inputRef}
              type="file"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) upload.mutate(file);
                e.target.value = "";
              }}
            />
            <Button size="sm" loading={upload.isPending} onClick={() => inputRef.current?.click()}>
              Upload
            </Button>
          </>
        )
      }
    >
      {items.length === 0 ? (
        <p className="text-sm text-muted">Attach proposals, contracts, or notes (up to 10 MB).</p>
      ) : (
        <ul className="space-y-2 text-sm">
          {items.map((a) => (
            <li key={a.id} className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <a href={`/api/w/${wid}/attachments/${a.id}`} className="block truncate font-medium text-accent hover:underline">
                  {String(a.filename)}
                </a>
                <p className="text-xs text-muted">{formatBytes(Number(a.size_bytes ?? 0))}</p>
              </div>
              {canDelete && (
                <button
                  type="button"
                  aria-label={`Delete ${a.filename}`}
                  className="shrink-0 text-xs text-muted hover:text-danger"
                  onClick={() => remove.mutate(a.id)}
                >
                  ✕
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {usage.data && (
        <p className="mt-3 text-[11px] text-muted">
          Workspace storage: {formatBytes(usage.data.used_bytes)} of {formatBytes(usage.data.quota_bytes)} used
        </p>
      )}
    </Card>
  );
}

/** GDPR/CCPA tools for a person: export their data, or erase them permanently. */
export function PrivacyActions({ wid, id, name }: { wid: string; id: string; name: string }) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const erase = useMutation({
    mutationFn: () => api<{ activities_deleted: number; activities_redacted: number }>(`/w/${wid}/people/${id}/erase`, { method: "POST" }),
    onSuccess: async (r) => {
      // Leave the page first so nothing refetches the erased record.
      await navigate({ to: "/w/$wid/people", params: { wid } });
      qc.removeQueries({ queryKey: ["w", wid, "people", id] });
      qc.removeQueries({ queryKey: ["w", wid, "timeline", "people", id] });
      invalidateRecords(qc, wid, "people");
      toast({ message: `Erased. ${r.activities_deleted} private items deleted, ${r.activities_redacted} shared items redacted.`, tone: "info" });
    },
  });
  return (
    <Card title="Privacy">
      <p className="mb-3 text-xs text-muted">For data access and deletion requests (GDPR, CCPA).</p>
      <div className="flex flex-wrap gap-2">
        <a href={`/api/w/${wid}/people/${id}/privacy-export`} download className="inline-flex h-8 items-center rounded-md border border-border bg-surface px-2.5 text-xs font-medium hover:bg-surface-2">
          Export their data
        </a>
        <Button size="sm" variant="ghost" className="text-danger" onClick={() => setOpen(true)}>
          Erase permanently…
        </Button>
      </div>
      <TypeToConfirm
        open={open}
        onClose={() => setOpen(false)}
        title="Erase this person permanently"
        description={
          <>
            Deletes this person, their tasks, and every email or note that involves only them. Shared emails are kept for the other people but their
            name and address are removed. This can't be undone. Copies in backups expire within 30 days.
          </>
        }
        phrase={name}
        action="Erase permanently"
        pending={erase.isPending}
        error={erase.error?.message}
        onConfirm={() => erase.mutate()}
      />
    </Card>
  );
}
