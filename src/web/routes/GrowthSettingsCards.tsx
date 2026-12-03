import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, Dialog, EmptyState, Field, Input, QueryError, Select, SkeletonList, Textarea, useConfirm, useToast } from "../components/ui";
import { api, type Member } from "../lib/api";
import { invalidateRecords, useMembers, usePipelines } from "../lib/hooks";

// ------------------------------------------------------------------ Automated Lead Routing

interface RoutingRule {
  id: string;
  name: string;
  enabled: boolean;
  position: number;
  mode: "round_robin" | "direct";
  apply_to: "all" | "forms" | "deals" | "people";
  match_field: string;
  match_op: "contains" | "eq" | "starts_with";
  match_value: string;
  assignee_ids: string[];
  cursor_index: number;
}

const MATCH_FIELD_LABELS: Record<string, string> = {
  any: "Match all incoming leads",
  email: "Email",
  domain: "Domain",
  company: "Company",
  industry: "Industry",
  state: "State / Region",
  city: "City",
  title: "Job title",
  source: "Source",
  name: "Name",
};

export function LeadRoutingCard() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const members = useMembers(wid);
  const q = useQuery({
    queryKey: ["w", wid, "lead-routing"],
    queryFn: () => api<{ items: RoutingRule[] }>(`/w/${wid}/lead-routing`).then((r) => r.items),
  });

  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [mode, setMode] = useState<"round_robin" | "direct">("round_robin");
  const [applyTo, setApplyTo] = useState<"all" | "forms" | "deals" | "people">("all");
  const [matchField, setMatchField] = useState("any");
  const [matchOp, setMatchOp] = useState<"contains" | "eq" | "starts_with">("contains");
  const [matchValue, setMatchValue] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const memberList = members.data?.members ?? [];
  const memberName = (id: string) => {
    const m = memberList.find((x) => x.id === id);
    return m ? (m.name ?? m.email) : "Unknown rep";
  };

  const refresh = () => qc.invalidateQueries({ queryKey: ["w", wid, "lead-routing"] });

  const create = useMutation({
    mutationFn: () =>
      api<RoutingRule>(`/w/${wid}/lead-routing`, {
        body: {
          name: name.trim(),
          mode,
          apply_to: applyTo,
          match_field: matchField,
          match_op: matchOp,
          match_value: matchField === "any" ? "" : matchValue.trim(),
          assignee_ids: selectedIds,
          enabled: true,
        },
      }),
    onSuccess: () => {
      refresh();
      setOpen(false);
      setName("");
      setMatchField("any");
      setMatchValue("");
      setSelectedIds([]);
      toast({ message: "Routing rule created", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => api(`/w/${wid}/lead-routing/${id}`, { method: "PATCH", body: { enabled } }),
    onSuccess: refresh,
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/lead-routing/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      refresh();
      toast({ message: "Routing rule deleted", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const toggleAssignee = (uid: string) => {
    setSelectedIds((prev) => (prev.includes(uid) ? prev.filter((x) => x !== uid) : [...prev, uid]));
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || selectedIds.length === 0 || create.isPending) return;
    create.mutate();
  };

  return (
    <Card
      title="Automated lead routing"
      actions={
        <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
          New rule
        </Button>
      }
    >
      <p className="mb-3 text-sm text-muted">
        Automatically assign unowned web-to-lead submissions, new contacts, and deals across reps using round-robin rotation or territory/field rules. Rules are evaluated top to bottom.
      </p>
      {q.isLoading && <SkeletonList rows={2} />}
      {q.error && <QueryError error={q.error} retry={() => q.refetch()} title="Couldn't load routing rules" />}
      {!q.isLoading && !q.error && (q.data?.length ?? 0) === 0 && (
        <EmptyState title="No routing rules yet">Add a round-robin or territory rule so new leads are assigned immediately.</EmptyState>
      )}
      {(q.data?.length ?? 0) > 0 && (
        <ul className="divide-y divide-border">
          {q.data!.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-2 py-2.5 text-sm">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">{r.name}</span>
                  <Badge tone={r.enabled ? "accent" : "neutral"}>{r.enabled ? "Active" : "Paused"}</Badge>
                  <Badge tone="neutral">{r.mode === "round_robin" ? "Round-robin" : "Direct"}</Badge>
                  <Badge tone="neutral">{r.apply_to === "all" ? "All sources" : r.apply_to}</Badge>
                </div>
                <p className="mt-0.5 text-xs text-muted">
                  {r.match_field === "any" || !r.match_value
                    ? "Matches all unowned records"
                    : `When ${MATCH_FIELD_LABELS[r.match_field] ?? r.match_field} ${r.match_op.replace("_", " ")} "${r.match_value}"`}
                  {" · "}
                  Reps: {r.assignee_ids.map(memberName).join(", ")}
                </p>
              </div>
              <Button size="sm" variant="ghost" onClick={() => toggle.mutate({ id: r.id, enabled: !r.enabled })} disabled={toggle.isPending}>
                {r.enabled ? "Pause" : "Enable"}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="text-danger"
                onClick={async () =>
                  (await confirm({ title: `Delete "${r.name}"?`, body: "New leads will no longer match this rule.", action: "Delete rule", danger: true })) &&
                  remove.mutate(r.id)
                }
              >
                Delete
              </Button>
            </li>
          ))}
        </ul>
      )}

      <Dialog open={open} onClose={() => setOpen(false)} title="New lead routing rule">
        <form onSubmit={onSubmit} className="space-y-3">
          <Field label="Rule name">
            {(p) => <Input {...p} required value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Inbound Round-Robin or Enterprise Territory" />}
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Distribution mode">
              {(p) => (
                <Select {...p} value={mode} onChange={(e) => setMode(e.target.value as "round_robin" | "direct")}>
                  <option value="round_robin">Round-robin (rotate evenly)</option>
                  <option value="direct">Direct (first selected rep)</option>
                </Select>
              )}
            </Field>
            <Field label="Applies to">
              {(p) => (
                <Select {...p} value={applyTo} onChange={(e) => setApplyTo(e.target.value as "all" | "forms" | "deals" | "people")}>
                  <option value="all">Forms, People & Deals</option>
                  <option value="forms">Web-to-lead forms only</option>
                  <option value="people">New people only</option>
                  <option value="deals">New deals only</option>
                </Select>
              )}
            </Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Condition field">
              {(p) => (
                <Select {...p} value={matchField} onChange={(e) => setMatchField(e.target.value)}>
                  {Object.entries(MATCH_FIELD_LABELS).map(([k, lbl]) => (
                    <option key={k} value={k}>
                      {lbl}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            {matchField !== "any" && (
              <>
                <Field label="Operator">
                  {(p) => (
                    <Select {...p} value={matchOp} onChange={(e) => setMatchOp(e.target.value as "contains" | "eq" | "starts_with")}>
                      <option value="contains">Contains</option>
                      <option value="eq">Equals</option>
                      <option value="starts_with">Starts with</option>
                    </Select>
                  )}
                </Field>
                <Field label="Value">
                  {(p) => <Input {...p} value={matchValue} onChange={(e) => setMatchValue(e.target.value)} placeholder="e.g. CA or .edu" />}
                </Field>
              </>
            )}
          </div>
          <div>
            <p className="mb-1.5 text-sm font-medium">Assign to reps ({selectedIds.length} selected)</p>
            <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-border p-2">
              {memberList.map((m) => (
                <label key={m.id} className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-sm hover:bg-surface-2">
                  <input type="checkbox" checked={selectedIds.includes(m.id)} onChange={() => toggleAssignee(m.id)} />
                  <span className="truncate">{m.name ?? m.email}</span>
                  <span className="ml-auto text-xs text-muted">{m.role}</span>
                </label>
              ))}
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={create.isPending} disabled={!name.trim() || selectedIds.length === 0}>
              Save rule
            </Button>
          </div>
        </form>
      </Dialog>
    </Card>
  );
}

// ------------------------------------------------------------------ Stage Checklists & Call Playbooks

interface StagePlaybook {
  stage_id: string;
  guidance: string;
  items: { id: string; label: string; required: boolean }[];
}

export function StagePlaybooksCard() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const pipes = usePipelines(wid);
  const playbooks = useQuery({
    queryKey: ["w", wid, "stage-playbooks"],
    queryFn: () => api<{ items: StagePlaybook[] }>(`/w/${wid}/stage-playbooks`).then((r) => r.items),
  });

  const allStages = (pipes.data ?? []).flatMap((p) => p.stages.map((s) => ({ ...s, pipelineName: p.name })));
  const [stageId, setStageId] = useState("");
  const [guidance, setGuidance] = useState("");
  const [items, setItems] = useState<{ id: string; label: string; required: boolean }[]>([]);
  const [newLabel, setNewLabel] = useState("");

  useEffect(() => {
    if (!stageId && allStages.length > 0) setStageId(allStages[0].id);
  }, [allStages, stageId]);

  useEffect(() => {
    if (!stageId) return;
    const found = playbooks.data?.find((p) => p.stage_id === stageId);
    setGuidance(found?.guidance ?? "");
    setItems(found?.items ?? []);
  }, [stageId, playbooks.data]);

  const save = useMutation({
    mutationFn: () => api(`/w/${wid}/stages/${stageId}/playbook`, { method: "PUT", body: { guidance: guidance.trim(), items } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["w", wid, "stage-playbooks"] });
      toast({ message: "Stage playbook saved", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const addItem = () => {
    const clean = newLabel.trim();
    if (!clean) return;
    setItems((prev) => [...prev, { id: `chk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`, label: clean, required: false }]);
    setNewLabel("");
  };

  return (
    <Card title="Stage checklists & call playbooks">
      <p className="mb-3 text-sm text-muted">
        Attach lightweight qualification checklists and talk tracks to any deal stage. Reps see the active checklist directly on every deal in that stage.
      </p>
      {pipes.isLoading || playbooks.isLoading ? (
        <SkeletonList rows={2} />
      ) : (pipes.error && !pipes.data) || (playbooks.error && !playbooks.data) ? (
        // Without the saved playbooks the editor would start empty, and saving would wipe them.
        <QueryError
          error={pipes.error ?? playbooks.error}
          retry={() => {
            void pipes.refetch();
            void playbooks.refetch();
          }}
          title="Couldn't load stage playbooks"
        />
      ) : allStages.length === 0 ? (
        <EmptyState title="No pipeline stages found" />
      ) : (
        <div className="space-y-4">
          <Field label="Pipeline stage">
            {(p) => (
              <Select {...p} value={stageId} onChange={(e) => setStageId(e.target.value)}>
                {allStages.map((s) => {
                  const count = playbooks.data?.find((pb) => pb.stage_id === s.id)?.items.length ?? 0;
                  return (
                    <option key={s.id} value={s.id}>
                      {s.pipelineName} — {s.name}
                      {count > 0 ? ` (${count} items)` : ""}
                    </option>
                  );
                })}
              </Select>
            )}
          </Field>

          <Field label="Call playbook / stage guidance" hint="Talking points, discovery questions, or exit criteria shown to reps.">
            {(p) => (
              <Textarea
                {...p}
                rows={3}
                value={guidance}
                onChange={(e) => setGuidance(e.target.value)}
                placeholder="e.g. Confirm decision-maker, timeline, and budget range before advancing to Proposal."
              />
            )}
          </Field>

          <div>
            <p className="mb-1.5 text-sm font-medium">Qualification checklist</p>
            {items.length > 0 && (
              <ul className="mb-2 space-y-1.5">
                {items.map((it, idx) => (
                  <li key={it.id} className="flex items-center gap-2 rounded-md border border-border bg-surface px-2.5 py-1.5 text-sm">
                    <span className="min-w-0 flex-1 truncate">{it.label}</span>
                    <label className="flex shrink-0 items-center gap-1 text-xs text-muted">
                      <input
                        type="checkbox"
                        checked={it.required}
                        onChange={(e) => setItems((prev) => prev.map((x, j) => (j === idx ? { ...x, required: e.target.checked } : x)))}
                      />
                      Required
                    </label>
                    <Button size="sm" variant="ghost" className="text-danger" onClick={() => setItems((prev) => prev.filter((_, j) => j !== idx))}>
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex gap-2">
              <Input
                value={newLabel}
                onChange={(e) => setNewLabel(e.target.value)}
                placeholder="Add checklist step (e.g. Champion identified)"
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addItem();
                  }
                }}
              />
              <Button type="button" onClick={addItem} disabled={!newLabel.trim()}>
                Add step
              </Button>
            </div>
          </div>

          <div className="flex justify-end">
            <Button variant="primary" loading={save.isPending} disabled={!stageId || !playbooks.data} onClick={() => save.mutate()}>
              Save playbook
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ Owner-Only Visibility Mode

export function VisibilitySettingsCard() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({
    queryKey: ["w", wid, "visibility-settings"],
    queryFn: () => api<{ visibility_mode: "workspace" | "owner_only" }>(`/w/${wid}/visibility-settings`),
  });
  const save = useMutation({
    mutationFn: (mode: "workspace" | "owner_only") => api(`/w/${wid}/visibility-settings`, { method: "PUT", body: { visibility_mode: mode } }),
    onSuccess: (_d, mode) => {
      qc.invalidateQueries({ queryKey: ["w", wid, "visibility-settings"] });
      toast({
        message: mode === "owner_only" ? "Owner-only visibility enabled" : "Workspace-wide visibility restored",
        tone: "info",
      });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const current = q.data?.visibility_mode ?? "workspace";

  return (
    <Card title="Record visibility">
      <p className="mb-3 text-sm text-muted">
        Control whether sales reps see all workspace records or only the contacts, companies, deals, and tasks assigned to them. Owners and admins always see everything.
      </p>
      {q.error && <QueryError error={q.error} retry={() => q.refetch()} title="Couldn't load visibility setting" />}
      <div className="grid gap-2 sm:grid-cols-2">
        {(
          [
            { id: "workspace", title: "Workspace-wide", desc: "Every teammate can browse and search all records." },
            { id: "owner_only", title: "Owner-only for reps", desc: "Members and viewers only see records assigned to them; admins see all." },
          ] as const
        ).map((opt) => (
          <button
            key={opt.id}
            type="button"
            disabled={q.isLoading || save.isPending}
            onClick={() => opt.id !== current && save.mutate(opt.id)}
            className={`rounded-lg border p-3 text-left transition ${
              current === opt.id ? "border-accent bg-accent-soft/40" : "border-border hover:bg-surface-2"
            }`}
          >
            <div className="flex items-center justify-between gap-2 text-sm font-medium">
              <span>{opt.title}</span>
              {current === opt.id && <Badge tone="accent">Active</Badge>}
            </div>
            <p className="mt-1 text-xs text-muted">{opt.desc}</p>
          </button>
        ))}
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------ Rep Offboarding / Reassign Dialog

export function ReassignMemberDialog({
  member,
  candidates,
  onClose,
}: {
  member: Member | null;
  candidates: Member[];
  onClose: () => void;
}) {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const others = candidates.filter((c) => c.id !== member?.id);
  const [toUserId, setToUserId] = useState("");
  const [removeAfter, setRemoveAfter] = useState(false);

  useEffect(() => {
    if (member) {
      setToUserId(others[0]?.id ?? "");
      setRemoveAfter(false);
    }
  }, [member?.id]);

  const reassign = useMutation({
    mutationFn: () =>
      api<{ reassigned: { people: number; companies: number; deals: number; tasks: number; records: number; forms: number }; removed: boolean }>(
        `/w/${wid}/members/${member!.id}/reassign`,
        { body: { to_user_id: toUserId, remove_member: removeAfter } },
      ),
    onSuccess: (res) => {
      const total =
        res.reassigned.people +
        res.reassigned.companies +
        res.reassigned.deals +
        res.reassigned.tasks +
        res.reassigned.records +
        res.reassigned.forms;
      qc.invalidateQueries({ queryKey: ["w", wid, "members"] });
      invalidateRecords(qc, wid);
      toast({
        message: `Transferred ${total} record${total === 1 ? "" : "s"}${res.removed ? " and removed teammate" : ""}`,
        tone: "info",
      });
      onClose();
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  if (!member) return null;

  return (
    <Dialog open={true} onClose={onClose} title={`Reassign records from ${member.name ?? member.email}`}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (toUserId && !reassign.isPending) reassign.mutate();
        }}
      >
        <p className="text-sm text-muted">
          Transfer all active contacts, companies, deals, open tasks, custom records, and web forms owned by <strong>{member.name ?? member.email}</strong> to another teammate in one step.
        </p>
        {others.length === 0 ? (
          <p className="text-sm text-danger">Invite another teammate before reassigning records.</p>
        ) : (
          <>
            <Field label="Transfer ownership to">
              {(p) => (
                <Select {...p} value={toUserId} onChange={(e) => setToUserId(e.target.value)}>
                  {others.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name ? `${m.name} (${m.email})` : m.email} — {m.role}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            {member.role !== "owner" && (
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" className="mt-0.5" checked={removeAfter} onChange={(e) => setRemoveAfter(e.target.checked)} />
                <span>
                  Also remove {member.name ?? member.email} from this workspace
                  <span className="block text-xs text-muted">Revokes their workspace access and API keys immediately after transfer.</span>
                </span>
              </label>
            )}
          </>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant={removeAfter ? "danger" : "primary"} loading={reassign.isPending} disabled={!toUserId}>
            {removeAfter ? "Transfer & offboard" : "Transfer records"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
