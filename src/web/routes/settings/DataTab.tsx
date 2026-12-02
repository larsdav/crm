import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { useWorkspace } from "../../components/Shell";
import { Badge, Button, Card, cx, Field, FieldAction, Input, QueryError, Select, SkeletonList, Spinner, TypeToConfirm, useConfirm, useCopy, useToast } from "../../components/ui";
import { api, ApiError, type TrashItem } from "../../lib/api";
import { guessField, IMPORT_FIELDS } from "../../lib/csv";
import { relative, TYPE_LABEL } from "../../lib/format";
import { invalidateConfig, invalidateRecords, useFields, useMe, useObjects } from "../../lib/hooks";
import { parseCsvFile } from "../../lib/parseCsvFile";
import { Duplicates } from "../Automation";
import { SampleDataCard } from "../ExtrasSettings";
import { SwitchCrm } from "../Importer";

export function DataTab() {
  const { isAdmin, canEdit, role } = useWorkspace();
  const owner = role === "owner";
  return (
    <>
      {canEdit && <Import />}
      {canEdit && <SwitchCrm />}
      {canEdit && <Duplicates />}
      {canEdit && <TrashCard />}
      {isAdmin && <SampleDataCard />}
      {isAdmin && <Export />}
      {owner && <Backups />}
      {owner && <Rewind />}
    </>
  );
}

function Import() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  // "people", "companies", or "records:<custom object id>"
  const [type, setType] = useState<string>("people");
  const [rows, setRows] = useState<string[][] | null>(null);
  const [mapping, setMapping] = useState<string[]>([]);
  const [result, setResult] = useState<{ created: number; updated: number; skipped: { index: number; reason: string }[] } | null>(null);
  // People match by email, companies by domain (or exact name): what to do with a row that's already in the CRM.
  const [onMatch, setOnMatch] = useState<"fill" | "overwrite" | "skip">("fill");
  const [fileError, setFileError] = useState<string | null>(null);
  const [parsing, setParsing] = useState(false);
  const picked = useRef(0);
  // Bumped to remount the file input, so the same file can be chosen again after an import.
  const [inputKey, setInputKey] = useState(0);
  const objects = useObjects(wid);
  const allFields = useFields(wid);
  type ImportField = { key: string; label: string; aliases: readonly string[] };
  /** The CRM fields a CSV column can map to, for people, companies or one custom object. */
  const fieldsFor = (t: string): readonly ImportField[] => {
    const oid = t.startsWith("records:") ? t.slice(8) : null;
    if (!oid) return IMPORT_FIELDS[t as "people" | "companies"];
    const def = objects.data?.find((o) => o.id === oid);
    return [
      { key: "name", label: "Name", aliases: ["name", "title", `${def?.singular.toLowerCase() ?? ""} name`] },
      ...(def?.link_companies ? [{ key: "company", label: "Company name", aliases: ["company", "company name", "organization", "account"] }] : []),
      ...(allFields.data ?? [])
        .filter((f) => f.object_type === oid)
        .map((f) => ({ key: `custom.${f.key}`, label: f.label, aliases: [f.label.toLowerCase(), f.key.replace(/_/g, " ")] })),
    ];
  };
  const objectId = type.startsWith("records:") ? type.slice(8) : null;
  const objectDef = objects.data?.find((o) => o.id === objectId);
  const fields = fieldsFor(type);
  const guess = (header: string[], t: string) => header.map((h) => guessField(h, fieldsFor(t) as unknown as { key: string; aliases: string[] }[]));
  const required = type === "people" ? "first_name" : "name";
  const many = objectDef?.plural.toLowerCase() ?? TYPE_LABEL[type]?.many.toLowerCase() ?? "records";

  const onFile = async (file: File | undefined) => {
    // Only the latest choice counts, even if an earlier, bigger file finishes parsing later.
    const pick = ++picked.current;
    setResult(null);
    setFileError(null);
    if (!file) return setRows(null);
    if (file.size > 5_000_000) {
      setRows(null);
      return setFileError("That file is over 5 MB. Split it into smaller files and import them one at a time.");
    }
    setParsing(true);
    try {
      const parsed = await parseCsvFile(file);
      if (pick !== picked.current) return;
      if (parsed.length < 2) {
        setRows(null);
        return setFileError("That file has no rows to import. It needs a header row and at least one more row.");
      }
      setRows(parsed);
      setMapping(guess(parsed[0] ?? [], type));
    } catch {
      if (pick !== picked.current) return;
      setRows(null);
      setFileError("Couldn't read that file. Check that it's a CSV and try again.");
    } finally {
      if (pick === picked.current) setParsing(false);
    }
  };

  const run = useMutation({
    mutationFn: async () => {
      const data = rows!.slice(1).map((r) => Object.fromEntries(mapping.map((k, i) => [k, r[i] ?? ""]).filter(([k]) => k)));
      let created = 0;
      let updated = 0;
      const skipped: { index: number; reason: string }[] = [];
      for (let i = 0; i < data.length; i += 1000) {
        const path = objectId ? `/w/${wid}/import/records?object_id=${objectId}` : `/w/${wid}/import/${type}?on_match=${onMatch}`;
        const res = await api<{ created: number; updated?: number; skipped: { index: number; reason: string }[] }>(path, {
          body: { rows: data.slice(i, i + 1000) },
        });
        created += res.created;
        updated += res.updated ?? 0;
        skipped.push(...res.skipped.map((s) => ({ ...s, index: s.index + i + 2 })));
      }
      return { created, updated, skipped };
    },
    onSuccess: (r) => {
      setResult(r);
      setRows(null);
      setInputKey((k) => k + 1);
      invalidateRecords(qc, wid);
      if (objectId) invalidateConfig(qc, wid, "objects");
    },
  });

  return (
    <Card title="Import from CSV">
      <div className="flex flex-wrap items-start gap-2">
        <Field label="Import">
          {(p) => (
            <Select
              {...p}
              className="w-40"
              value={type}
              onChange={(e) => {
                const t = e.target.value;
                setType(t);
                setResult(null);
                // The chosen file stays: only the column matching depends on the type.
                if (rows) setMapping(guess(rows[0] ?? [], t));
              }}
            >
              <option value="people">People</option>
              <option value="companies">Companies</option>
              {objects.data?.map((o) => (
                <option key={o.id} value={`records:${o.id}`}>
                  {o.plural}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <div className="min-w-0 flex-1 sm:min-w-56">
          <Field label="CSV file" error={fileError ?? undefined} hint="Exports from HubSpot, Pipedrive, Salesforce and spreadsheets work.">
            {(p) => <Input key={inputKey} {...p} type="file" accept=".csv,text/csv" aria-busy={parsing || undefined} onChange={(e) => onFile(e.target.files?.[0])} className="py-1.5" />}
          </Field>
        </div>
      </div>
      {parsing && (
        <p role="status" className="mt-3 flex items-center gap-2 text-sm text-muted">
          <Spinner small /> Reading the file…
        </p>
      )}
      {rows && rows.length > 1 && (
        <div className="mt-4 space-y-3">
          <p className="text-sm text-muted">{rows.length - 1} rows found. Match your columns to CRM fields:</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {rows[0].map((h, i) => (
              <label key={i} className="flex items-center gap-2 text-sm">
                <span className="w-32 truncate" title={h}>{h || `Column ${i + 1}`}</span>
                <Select value={mapping[i]} onChange={(e) => setMapping((m) => m.map((x, j) => (j === i ? e.target.value : x)))}>
                  <option value="">Skip</option>
                  {fields.map((f) => (
                    <option key={f.key} value={f.key}>{f.label}</option>
                  ))}
                </Select>
              </label>
            ))}
          </div>
          {!objectId && (
            <label className="flex flex-wrap items-center gap-2 text-sm">
              <span className="text-muted">{type === "people" ? "If someone's email is already in the CRM:" : "If a company's domain or name is already in the CRM:"}</span>
              <Select aria-label="When a row matches an existing record" className="w-56" value={onMatch} onChange={(e) => setOnMatch(e.target.value as "fill" | "overwrite" | "skip")}>
                <option value="fill">Fill in their blank fields</option>
                <option value="overwrite">Update with the file's values</option>
                <option value="skip">Skip the row</option>
              </Select>
            </label>
          )}
          <Button variant="primary" loading={run.isPending} onClick={() => run.mutate()} disabled={!mapping.includes(required)}>
            Import {rows.length - 1} rows
          </Button>
          {run.error && (
            <p role="alert" className="text-sm text-danger">
              {run.error instanceof ApiError ? run.error.message : "The import stopped because the server couldn't be reached."} Rows before the failure may already be
              imported; running it again skips or matches those.
            </p>
          )}
        </div>
      )}
      {result && (
        <div className="mt-4 text-sm" role="status">
          <p>
            Imported {result.created} new {many}
            {result.updated > 0 && `, updated ${result.updated} already in the CRM`}.
          </p>
          {result.skipped.length > 0 && (
            <details className="mt-1">
              <summary className="cursor-pointer text-muted">{result.skipped.length} rows skipped</summary>
              <ul className="mt-1 max-h-40 overflow-auto text-xs text-muted">
                {result.skipped.map((s) => <li key={s.index}>Row {s.index}: {s.reason}</li>)}
              </ul>
            </details>
          )}
        </div>
      )}
    </Card>
  );
}

const TRASH_TYPE_LABEL: Record<TrashItem["type"], string> = {
  people: "Person",
  companies: "Company",
  deals: "Deal",
  tasks: "Task",
  records: "Custom record",
};

function TrashCard() {
  const { wid, isAdmin } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [filter, setFilter] = useState<"all" | TrashItem["type"]>("all");
  const key = ["w", wid, "trash"];
  const trash = useQuery({
    queryKey: key,
    queryFn: () => api<{ items: TrashItem[] }>(`/w/${wid}/trash`).then((r) => r.items),
  });
  const restore = useMutation({
    mutationFn: (item: TrashItem) => api(`/w/${wid}/${item.type}/${item.id}/restore`, { method: "POST" }),
    onSuccess: (_d, item) => {
      qc.invalidateQueries({ queryKey: key });
      invalidateRecords(qc, wid, item.type);
      if (item.type === "records") invalidateConfig(qc, wid, "objects");
      toast({ message: `Restored "${item.title}"`, tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const purgeOne = useMutation({
    mutationFn: (item: TrashItem) => api(`/w/${wid}/trash/${item.type}/${item.id}`, { method: "DELETE" }),
    onSuccess: (_d, item) => {
      qc.invalidateQueries({ queryKey: key });
      qc.invalidateQueries({ queryKey: ["w", wid, "attachments-usage"] });
      toast({ message: `Permanently deleted "${item.title}"`, tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const emptyTrash = useMutation({
    mutationFn: () => api<{ deleted: number }>(`/w/${wid}/trash`, { method: "DELETE" }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: key });
      qc.invalidateQueries({ queryKey: ["w", wid, "attachments-usage"] });
      toast({ message: `Emptied Trash (${res.deleted} ${res.deleted === 1 ? "item" : "items"} permanently deleted)`, tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const allItems = trash.data ?? [];
  const presentTypes = [...new Set(allItems.map((i) => i.type))];
  const visible = filter === "all" ? allItems : allItems.filter((i) => i.type === filter);

  return (
    <Card
      title="Recently deleted (Trash)"
      actions={
        isAdmin && allItems.length > 0 ? (
          <Button
            size="sm"
            variant="ghost"
            className="text-danger"
            loading={emptyTrash.isPending}
            onClick={async () =>
              (await confirm({
                title: `Empty Trash (${allItems.length} ${allItems.length === 1 ? "item" : "items"})?`,
                body: "Permanently deletes every item in Trash along with its files. This cannot be undone.",
                action: "Empty Trash",
                danger: true,
              })) && emptyTrash.mutate()
            }
          >
            Empty Trash
          </Button>
        ) : undefined
      }
    >
      <p className="mb-3 text-sm text-muted">
        Soft-deleted people, companies, deals, tasks, and custom records stay here for 30 days before being permanently removed automatically.
      </p>
      {presentTypes.length > 1 && (
        <div className="mb-3 flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => setFilter("all")}
            className={cx(
              "h-7 rounded-full px-2.5 text-xs font-medium",
              filter === "all" ? "bg-accent-soft text-accent" : "border border-border bg-bg text-muted hover:text-fg",
            )}
          >
            All ({allItems.length})
          </button>
          {presentTypes.map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setFilter(t)}
              className={cx(
                "h-7 rounded-full px-2.5 text-xs font-medium",
                filter === t ? "bg-accent-soft text-accent" : "border border-border bg-bg text-muted hover:text-fg",
              )}
            >
              {TRASH_TYPE_LABEL[t]} ({allItems.filter((x) => x.type === t).length})
            </button>
          ))}
        </div>
      )}
      {trash.isLoading && <SkeletonList rows={3} />}
      {trash.error && <QueryError error={trash.error} retry={() => trash.refetch()} title="Couldn't load deleted records" />}
      {!trash.isLoading && !trash.error && visible.length === 0 && (
        <p className="text-sm text-muted">Trash is empty.</p>
      )}
      {visible.length > 0 && (
        <ul className="divide-y divide-border rounded-md border border-border">
          {visible.map((item) => (
            <li key={`${item.type}:${item.id}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge>{TRASH_TYPE_LABEL[item.type]}</Badge>
                  <span className="truncate font-medium">{item.title}</span>
                </div>
                <p className="mt-0.5 truncate text-xs text-muted">
                  {[item.subtitle, `Deleted ${relative(item.deleted_at)}`].filter(Boolean).join(" · ")}
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  loading={restore.isPending && restore.variables?.id === item.id}
                  onClick={() => restore.mutate(item)}
                >
                  Restore
                </Button>
                {isAdmin && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-danger"
                    loading={purgeOne.isPending && purgeOne.variables?.id === item.id}
                    onClick={async () =>
                      (await confirm({
                        title: `Delete "${item.title}" permanently?`,
                        body: "Removes this record and any files attached only to it forever. This cannot be undone.",
                        action: "Delete permanently",
                        danger: true,
                      })) && purgeOne.mutate(item)
                    }
                  >
                    Delete permanently
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

interface Job {
  id: string;
  status: "running" | "done" | "failed";
  rows: number;
  bytes: number;
  created_at: number;
  error: string | null;
}

function Export() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const jobs = useQuery({
    queryKey: ["w", wid, "exports"],
    queryFn: () => api<{ items: Job[] }>(`/w/${wid}/exports`),
    refetchInterval: (q) => (q.state.data?.items.some((j) => j.status === "running") ? 2000 : false),
  });
  const start = useMutation({
    mutationFn: () => api(`/w/${wid}/exports`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["w", wid, "exports"] }),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  return (
    <Card title="Export">
      <p className="mb-3 text-sm text-muted">
        Everything (records, relationships, timeline, custom fields, automations and the audit log) as one NDJSON file: one JSON object per line.
        Large workspaces are exported in the background. Exports are kept for 7 days.
      </p>
      <Button onClick={() => start.mutate()} loading={start.isPending} disabled={jobs.data?.items.some((j) => j.status === "running")}>
        Start export
      </Button>
      {jobs.isLoading && <SkeletonList rows={1} className="mt-3" />}
      {jobs.error && <QueryError className="mt-3" error={jobs.error} retry={() => jobs.refetch()} title="Couldn't load exports" />}
      <ul className="mt-3 divide-y divide-border">
        {jobs.data?.items.map((j) => (
          <li key={j.id} className="flex items-center gap-3 py-2 text-sm">
            <span className="flex-1">{new Date(j.created_at).toLocaleString()}</span>
            {j.status === "running" && <Badge tone="accent">preparing…</Badge>}
            {j.status === "failed" && <Badge tone="danger">failed</Badge>}
            {j.status === "done" && (
              <>
                <span className="text-xs text-muted">{j.rows.toLocaleString()} rows · {(j.bytes / 1_048_576).toFixed(1)} MB</span>
                <a className="text-accent hover:underline" href={`/api/w/${wid}/exports/${j.id}/download`} download>
                  Download
                </a>
              </>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

function Backups() {
  const { wid } = useWorkspace();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const backups = useQuery({ queryKey: ["w", wid, "backups"], queryFn: () => api<{ items: Job[] }>(`/w/${wid}/backups`) });
  const restore = useMutation({
    mutationFn: (id: string) => api<{ workspace_id: string }>(`/w/${wid}/backups/${id}/restore`, { method: "POST" }),
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: ["me"] });
      toast({ message: "Restoring into a new workspace. Data appears as it's copied.", tone: "info" });
      navigate({ to: "/w/$wid", params: { wid: r.workspace_id } });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const done = backups.data?.items.filter((b) => b.status === "done") ?? [];
  return (
    <Card title="Backups">
      <p className="mb-3 text-sm text-muted">
        Automatic nightly backups, kept for 30 days. Restoring creates a <strong>new</strong> workspace from the backup, so your live data is never
        overwritten. Compare the two, then keep whichever you need.
      </p>
      {backups.isLoading ? (
        <SkeletonList rows={1} />
      ) : backups.error ? (
        <QueryError error={backups.error} retry={() => backups.refetch()} title="Couldn't load backups" />
      ) : done.length === 0 ? (
        <p className="text-sm text-muted">The first backup runs tonight.</p>
      ) : (
        <ul className="divide-y divide-border">
          {done.slice(0, 30).map((b) => (
            <li key={b.id} className="flex items-center gap-3 py-2 text-sm">
              <span className="flex-1">{new Date(b.created_at).toLocaleDateString(undefined, { dateStyle: "full" })}</span>
              <span className="text-xs text-muted">{b.rows.toLocaleString()} rows</span>
              <Button
                size="sm"
                loading={restore.isPending && restore.variables === b.id}
                onClick={async () =>
                  (await confirm({
                    title: "Restore this backup?",
                    body: "It's restored into a new workspace. Your live data isn't changed.",
                    action: "Restore into a new workspace",
                  })) && restore.mutate(b.id)
                }
              >
                Restore…
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

const pad = (n: number) => String(n).padStart(2, "0");
const toLocalInput = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
function toIsoWithOffset(local: string): string {
  const d = new Date(local);
  const off = -d.getTimezoneOffset();
  return `${toLocalInput(d)}:00${off >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}
const REWIND_DAYS = 30;

/** Owner-only: return the live workspace to an earlier moment (and undo that). */
function Rewind() {
  const { wid } = useWorkspace();
  const me = useMe();
  const qc = useQueryClient();
  const toast = useToast();
  const copy = useCopy();
  const workspaceName = me.data?.workspaces.find((w) => w.id === wid)?.name ?? "";
  const [when, setWhen] = useState("");
  const [invalid, setInvalid] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<{ kind: "rewind"; to: string } | { kind: "undo"; bookmark: string } | null>(null);
  const [bookmark, setBookmark] = useState<string | null>(null);
  const now = new Date();
  const earliest = new Date(now.getTime() - REWIND_DAYS * 86_400_000);

  const rewind = useMutation({
    mutationFn: (v: { kind: "rewind"; to: string } | { kind: "undo"; bookmark: string }) =>
      api<{ ok: true; undo_bookmark: string }>(`/w/${wid}/rewind`, {
        body: v.kind === "rewind" ? { to: v.to, confirm_name: workspaceName } : { bookmark: v.bookmark, confirm_name: workspaceName },
      }),
    onSuccess: (r, v) => {
      setConfirming(null);
      setWhen("");
      setBookmark(r.undo_bookmark ?? null);
      qc.invalidateQueries({ queryKey: ["w", wid] });
      qc.invalidateQueries({ queryKey: ["me"] });
      toast({ message: v.kind === "rewind" ? "Workspace rewound" : "Rewind undone", tone: "info" });
    },
  });

  const start = () => {
    if (!when) return setInvalid("Choose the date and time to go back to.");
    const t = new Date(when).getTime();
    if (Number.isNaN(t)) return setInvalid("That isn't a valid date and time.");
    if (t > Date.now()) return setInvalid("Choose a time in the past.");
    if (t < Date.now() - REWIND_DAYS * 86_400_000) return setInvalid(`You can go back ${REWIND_DAYS} days at most.`);
    setInvalid(null);
    rewind.reset();
    setConfirming({ kind: "rewind", to: toIsoWithOffset(when) });
  };

  return (
    <Card title="Rewind workspace">
      <p className="mb-3 text-sm text-muted">
        Return this workspace to how it was at any moment in the last {REWIND_DAYS} days. This changes the <strong>live</strong> workspace for everyone:
        records, settings and anything else changed after that moment go back to how they were. Files and search entries created after that moment are not
        removed. You can undo a rewind afterwards.
      </p>
      <form
        className="flex flex-wrap items-start gap-2"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          start();
        }}
      >
        <Field label="Go back to" error={invalid ?? undefined} hint="In your local time.">
          {(p) => (
            <Input
              {...p}
              type="datetime-local"
              className="w-60"
              min={toLocalInput(earliest)}
              max={toLocalInput(now)}
              value={when}
              onChange={(e) => {
                setWhen(e.target.value);
                if (invalid) setInvalid(null);
              }}
            />
          )}
        </Field>
        <FieldAction>
          <Button type="submit" variant="danger">
            Rewind…
          </Button>
        </FieldAction>
      </form>
      {bookmark && (
        <div role="status" className="mt-4 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
          <p className="mb-2 font-medium">Rewound. Keep this undo bookmark if you might want to go back to how things were just before.</p>
          <div className="flex flex-wrap gap-2">
            <Input readOnly className="min-w-40 flex-1" value={bookmark} aria-label="Undo bookmark" onFocus={(e) => e.target.select()} />
            <Button onClick={() => copy(bookmark, "Bookmark copied")}>Copy</Button>
            <Button
              onClick={() => {
                rewind.reset();
                setConfirming({ kind: "undo", bookmark });
              }}
            >
              Undo rewind
            </Button>
          </div>
        </div>
      )}
      <TypeToConfirm
        open={!!confirming}
        onClose={() => setConfirming(null)}
        title={confirming?.kind === "undo" ? "Undo the rewind" : "Rewind workspace"}
        description={
          confirming?.kind === "undo" ? (
            <>Puts the live workspace back to how it was just before the rewind, for everyone.</>
          ) : (
            <>
              Returns the live workspace to <strong className="text-fg">{when ? new Date(when).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" }) : ""}</strong> for
              everyone. Changes made after that moment are rolled back; files and search entries created since then are not removed.
            </>
          )
        }
        phrase={workspaceName}
        action={confirming?.kind === "undo" ? "Undo rewind" : "Rewind workspace"}
        pending={rewind.isPending}
        error={rewind.error ? (rewind.error instanceof ApiError ? rewind.error.message : "Couldn't reach the server. Nothing was changed.") : undefined}
        onConfirm={() => confirming && rewind.mutate(confirming)}
      />
    </Card>
  );
}
