import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, Field, Input, Select, Spinner } from "../components/ui";
import { invalidateConfig, invalidateRecords } from "../lib/hooks";
import { api } from "../lib/api";
import { parseCsvFile } from "../lib/parseCsvFile";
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
  const [fileErrors, setFileErrors] = useState<Partial<Record<Kind, string>>>({});
  /** Files still being read (parsing runs in a worker, so it can take a moment for big exports). */
  const [reading, setReading] = useState<ReadonlySet<string>>(new Set());
  const parsing = reading.size;
  const def = SOURCES.find((s) => s.id === source)!;

  const latest = useRef<Partial<Record<Kind, number>>>({});
  const pick = async (kind: Kind, file: File | undefined) => {
    // A later choice for the same slot wins, even if this file finishes parsing after it.
    const token = (latest.current[kind] = (latest.current[kind] ?? 0) + 1);
    const stale = () => latest.current[kind] !== token;
    setResults(null);
    const drop = () => setFiles(({ [kind]: _, ...rest }) => rest);
    const fail = (message: string) => {
      drop();
      setFileErrors((e) => ({ ...e, [kind]: message }));
    };
    setFileErrors(({ [kind]: _, ...rest }) => rest);
    if (!file) return drop();
    if (file.size > 50_000_000) return fail("That file is over 50 MB. Split the export into smaller files.");
    const forSource = source;
    const job = `${forSource}:${kind}:${token}`;
    setReading((r) => new Set(r).add(job));
    try {
      const converted = convert(forSource, kind, await parseCsvFile(file));
      if (stale()) return;
      setFiles((f) => ({ ...f, [kind]: { ...converted, name: file.name } }));
    } catch {
      if (!stale()) fail("Couldn't read that file. Check that it's a CSV export and try again.");
    } finally {
      setReading((r) => {
        const n = new Set(r);
        n.delete(job);
        return n;
      });
    }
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
      invalidateRecords(qc, wid);
      // Imports can add pipelines and stages.
      invalidateConfig(qc, wid, "pipelines");
    },
    onError: () => {
      setProgress(null);
      // Earlier chunks did go in: show them wherever those records are listed.
      invalidateRecords(qc, wid);
      invalidateConfig(qc, wid, "pipelines");
    },
  });

  const ready = Object.values(files).some((f) => f && f.rows.length);
  return (
    <Card title="Switch from another CRM">
      <div className="mb-3 flex flex-wrap items-start gap-3">
        <Field label="Coming from">
          {(p) => (
            <Select
              {...p}
              className="w-44"
              value={source}
              onChange={(e) => {
                setSource(e.target.value as SourceId);
                // Files still being read belong to the old CRM: drop them when they finish.
                for (const k of Object.keys(latest.current) as Kind[]) latest.current[k] = (latest.current[k] ?? 0) + 1;
                setReading(new Set());
                setFiles({});
                setFileErrors({});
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
        <p className="min-w-0 flex-1 pt-1 text-xs text-muted sm:min-w-60 sm:pt-5">{def.howTo}</p>
      </div>
      <div className="space-y-3">
        {def.files.map((slot) => {
          const f = files[slot.kind];
          return (
            // Keyed by source too: switching CRM gives fresh, empty file inputs.
            <div key={`${source}:${slot.kind}`} className="rounded-md border border-border p-3">
              <Field label={`${slot.label} (${slot.hint})`} error={fileErrors[slot.kind]}>
                {(p) => <Input {...p} type="file" accept=".csv,text/csv" className="py-1.5" onChange={(e) => pick(slot.kind, e.target.files?.[0])} />}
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
      {parsing > 0 && (
        <p role="status" className="mt-3 flex items-center gap-2 text-sm text-muted">
          <Spinner small /> Reading {parsing === 1 ? "the file" : `${parsing} files`}…
        </p>
      )}
      <Button className="mt-3" variant="primary" disabled={!ready || parsing > 0} loading={run.isPending} onClick={() => run.mutate()}>
        Import
      </Button>
      {progress && (
        <div className="mt-3" role="status">
          <p className="text-xs text-muted">
            Importing {progress.kind}… {progress.done.toLocaleString()} of {progress.total.toLocaleString()}
          </p>
          <progress className="w-full" aria-label={`Importing ${progress.kind}`} max={progress.total} value={progress.done} />
        </div>
      )}
      {run.error && (
        <p role="alert" className="mt-2 text-sm text-danger">
          {run.error.message} Anything imported before the failure is kept; running the import again updates it rather than duplicating.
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
