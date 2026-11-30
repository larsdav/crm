import { useMutation, useQueryClient } from "@tanstack/react-query";
import { invalidateWorkspace } from "../lib/hooks";
import { useState } from "react";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, Field, Input, Select } from "../components/ui";
import { api } from "../lib/api";
import { parseCsv } from "../lib/csv";
import { type Converted, convert, IMPORT_ORDER, type Kind, SOURCES, type SourceId } from "../lib/importers";

const CHUNK = 400;
type Result = { created: number; updated: number; skipped: { index: number; reason: string }[] };

/** Move from HubSpot, Pipedrive or Salesforce, keeping how records relate to each other. */
export function SwitchCrm() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const [source, setSource] = useState<SourceId>("hubspot");
  const [files, setFiles] = useState<Partial<Record<Kind, Converted & { name: string }>>>({});
  const [progress, setProgress] = useState<{ kind: Kind; done: number; total: number } | null>(null);
  const [results, setResults] = useState<Partial<Record<Kind, Result>> | null>(null);
  const def = SOURCES.find((s) => s.id === source)!;

  const pick = async (kind: Kind, file: File | undefined) => {
    setResults(null);
    if (!file) return setFiles(({ [kind]: _, ...rest }) => rest);
    if (file.size > 50_000_000) return alert("Files over 50 MB: please split the export.");
    const converted = convert(source, kind, parseCsv(await file.text()));
    setFiles((f) => ({ ...f, [kind]: { ...converted, name: file.name } }));
  };

  const run = useMutation({
    mutationFn: async () => {
      const out: Partial<Record<Kind, Result>> = {};
      for (const kind of IMPORT_ORDER) {
        const f = files[kind];
        if (!f?.rows.length) continue;
        const total: Result = { created: 0, updated: 0, skipped: [] };
        for (let i = 0; i < f.rows.length; i += CHUNK) {
          setProgress({ kind, done: i, total: f.rows.length });
          const r = await api<Result>(`/w/${wid}/import/crm/${kind}`, { body: { source, rows: f.rows.slice(i, i + CHUNK) } });
          total.created += r.created;
          total.updated += r.updated;
          // +2: header row, and spreadsheets count from 1.
          total.skipped.push(...r.skipped.map((s) => ({ ...s, index: s.index + i + 2 })));
        }
        out[kind] = total;
      }
      return out;
    },
    onSuccess: (r) => {
      setResults(r);
      setProgress(null);
      invalidateWorkspace(qc, wid, "pipelines");
    },
    onError: () => setProgress(null),
  });

  const ready = Object.values(files).some((f) => f && f.rows.length);
  return (
    <Card title="Switch from another CRM">
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <Field label="Coming from">
          {(p) => (
            <Select
              {...p}
              className="w-44"
              value={source}
              onChange={(e) => {
                setSource(e.target.value as SourceId);
                setFiles({});
                setResults(null);
              }}
            >
              {SOURCES.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <p className="min-w-60 flex-1 text-xs text-muted">{def.howTo}</p>
      </div>
      <div className="space-y-3">
        {def.files.map((slot) => {
          const f = files[slot.kind];
          return (
            <div key={slot.kind} className="rounded-md border border-border p-3">
              <Field label={`${slot.label} (${slot.hint})`}>
                {(p) => <Input {...p} type="file" accept=".csv,text/csv" className="h-auto py-1.5" onChange={(e) => pick(slot.kind, e.target.files?.[0])} />}
              </Field>
              {f && (
                <p className="mt-2 text-xs text-muted">
                  <Badge tone={f.rows.length ? "success" : "danger"}>{f.rows.length.toLocaleString()} rows</Badge>{" "}
                  Recognised: {Object.keys(f.matched).join(", ") || "nothing"}
                  {f.missing.length > 0 && <span> · Not found: {f.missing.join(", ")}</span>}
                </p>
              )}
            </div>
          );
        })}
      </div>
      <p className="mt-3 text-xs text-muted">
        Records are linked using {def.name}'s own ids, so companies, contacts, deals, notes and tasks stay connected. Matching emails and domains are
        merged rather than duplicated, and running the same import again updates instead of duplicating. Fields you've already filled in here are never
        overwritten.
      </p>
      <Button className="mt-3" variant="primary" disabled={!ready} loading={run.isPending} onClick={() => run.mutate()}>
        Import
      </Button>
      {progress && (
        <div className="mt-3" role="status">
          <p className="text-xs text-muted">
            Importing {progress.kind}… {progress.done.toLocaleString()} of {progress.total.toLocaleString()}
          </p>
          <progress className="w-full" max={progress.total} value={progress.done} />
        </div>
      )}
      {run.error && (
        <p role="alert" className="mt-2 text-sm text-danger">
          {run.error.message}
        </p>
      )}
      {results && (
        <div className="mt-3 space-y-1 text-sm" role="status">
          {IMPORT_ORDER.filter((k) => results[k]).map((k) => (
            <div key={k}>
              <strong className="capitalize">{k}</strong>: {results[k]!.created} added, {results[k]!.updated} matched existing
              {results[k]!.skipped.length > 0 && (
                <details className="inline">
                  <summary className="ml-1 inline cursor-pointer text-warning">{results[k]!.skipped.length} skipped</summary>
                  <ul className="mt-1 max-h-32 overflow-auto text-xs text-muted">
                    {results[k]!.skipped.slice(0, 50).map((s) => (
                      <li key={s.index}>
                        Row {s.index}: {s.reason}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
