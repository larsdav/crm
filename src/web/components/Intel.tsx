import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { dealSignals } from "../../shared/health";
import { api, type Rec } from "../lib/api";
import { relative } from "../lib/format";
import { useFeatures } from "../lib/hooks";
import { useWorkspace } from "./Shell";
import { Badge, Button, Card, Skeleton, useToast } from "./ui";

type RecordType = "people" | "companies" | "deals";

/** Rule-based deal health, explained in words. */
export function DealHealth({ deal }: { deal: Rec }) {
  const signals = dealSignals(deal);
  if (deal.stage_kind !== "open") return null;
  return (
    <Card title="Deal health">
      {signals.length === 0 ? (
        <p className="text-sm text-success">✓ On track: recent activity, a next step and more than one contact.</p>
      ) : (
        <ul className="space-y-1 text-sm">
          {signals.map((s) => (
            <li key={s.code} className="flex items-center gap-2">
              <Badge tone={s.severity === "high" ? "danger" : "warning"}>{s.severity === "high" ? "High" : "Medium"}</Badge>
              {s.label}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

interface Summary {
  summary: string;
  key_points: string[];
  next_steps: string[];
  risks: string[];
  generated_at: number;
  cached: boolean;
}

/** "Catch me up": an AI summary generated on demand (cached until the record changes). */
export function CatchMeUp({ type, id }: { type: RecordType; id: string }) {
  const { wid } = useWorkspace();
  const features = useFeatures(wid);
  const qc = useQueryClient();
  const key = ["w", wid, "summary", type, id];
  const data = qc.getQueryData<Summary>(key);
  const gen = useMutation({
    mutationFn: (refresh: boolean) => api<Summary>(`/w/${wid}/${type}/${id}/summary`, { body: { refresh } }),
    onSuccess: (r) => qc.setQueryData(key, r),
  });
  if (!features.data?.ai) return null;
  const s = gen.data ?? data;
  return (
    <Card
      title="✨ Catch me up"
      actions={
        s && (
          <Button size="sm" variant="ghost" onClick={() => gen.mutate(true)} loading={gen.isPending}>
            Refresh
          </Button>
        )
      }
    >
      {!s && !gen.isPending && (
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm text-muted">Get an AI summary of where this stands, what's next and what's at risk.</p>
          <Button variant="primary" size="sm" onClick={() => gen.mutate(false)}>
            Summarize
          </Button>
        </div>
      )}
      {gen.isPending && !s && <Skeleton className="h-24" />}
      {gen.error && (
        <p role="alert" className="text-sm text-danger">
          {gen.error.message}
        </p>
      )}
      {s && (
        <div className="space-y-3 text-sm">
          <p>{s.summary}</p>
          <List title="Key points" items={s.key_points} />
          <List title="Next steps" items={s.next_steps} />
          <List title="Risks" items={s.risks} />
          <p className="text-xs text-muted">
            AI-generated {relative(s.generated_at)} from this record's data. Check before acting on it.
          </p>
        </div>
      )}
    </Card>
  );
}

function List({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <div>
      <p className="text-xs font-medium text-muted">{title}</p>
      <ul className="ml-4 list-disc">
        {items.map((x, i) => (
          <li key={i}>{x}</li>
        ))}
      </ul>
    </div>
  );
}

interface Suggestion {
  id: string;
  kind: "update_field" | "create_task";
  payload: { field?: string; value?: string; title?: string; due_in_days?: number | null };
  created_at: number;
}

/** AI suggestions from captured emails. Nothing changes until someone accepts. */
export function Suggestions({ type, id }: { type: RecordType; id: string }) {
  const { wid, canEdit } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({
    queryKey: ["w", wid, "suggestions", type, id],
    queryFn: () => api<{ items: Suggestion[] }>(`/w/${wid}/${type}/${id}/suggestions`),
  });
  const act = useMutation({
    mutationFn: ({ s, accept }: { s: Suggestion; accept: boolean }) => api(`/w/${wid}/suggestions/${s.id}/${accept ? "accept" : "dismiss"}`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["w", wid] }),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  if (!q.data?.items.length) return null;
  return (
    <Card title={<span className="flex items-center gap-2">✨ Suggestions from email <Badge tone="accent">{q.data.items.length}</Badge></span>}>
      <ul className="space-y-2">
        {q.data.items.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="min-w-0 flex-1">
              {s.kind === "update_field" ? (
                <>
                  Set <strong>{s.payload.field}</strong> to “{s.payload.value}”
                </>
              ) : (
                <>
                  Add task “{s.payload.title}”{s.payload.due_in_days != null && <span className="text-muted"> · due in {s.payload.due_in_days} day(s)</span>}
                </>
              )}
            </span>
            {canEdit && (
              <span className="flex gap-1">
                <Button size="sm" variant="primary" onClick={() => act.mutate({ s, accept: true })} disabled={act.isPending}>
                  Accept
                </Button>
                <Button size="sm" variant="ghost" onClick={() => act.mutate({ s, accept: false })} disabled={act.isPending}>
                  Dismiss
                </Button>
              </span>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}
