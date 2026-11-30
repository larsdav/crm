import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { type FormEvent, useEffect, useId, useMemo, useState } from "react";
import {
  BUCKETS,
  DATE_PRESETS,
  describeSpec,
  type FieldType,
  findObject,
  type ReportField,
  type ReportObjectInfo,
  type ReportSpec,
} from "../../shared/report-core";
import { BarChart } from "../components/BarChart";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, cx, EmptyState, Field, Input, Select, Skeleton, useToast } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { money } from "../lib/format";
import { useFeatures, useMembers } from "../lib/hooks";

interface Result {
  rows: { label: string | null; value: number; count: number }[];
  total: { value: number; count: number };
  truncated: boolean;
  value_type: "count" | "number" | "money";
  label_type: FieldType | null;
  currency: string | null;
  currencies: string[];
}
interface Saved {
  id: string;
  name: string;
  spec: ReportSpec;
  created_by: string;
}

const EXAMPLES = [
  "Open pipeline by stage",
  "Won revenue by owner this quarter",
  "New deals per month this year",
  "Tasks completed by assignee in the last 30 days",
  "Emails logged per week in the last 90 days",
];

const DEFAULT_SPEC: ReportSpec = { object: "deals", measure: { fn: "count" }, group_by: { field: "stage" }, filters: [], limit: 25, chart: "bar" };

const PRESET_LABEL: Record<(typeof DATE_PRESETS)[number], string> = {
  today: "Today", yesterday: "Yesterday", last_7_days: "Last 7 days", last_30_days: "Last 30 days", last_90_days: "Last 90 days",
  last_12_months: "Last 12 months", this_week: "This week", this_month: "This month", last_month: "Last month",
  this_quarter: "This quarter", last_quarter: "Last quarter", this_year: "This year", last_year: "Last year",
  next_30_days: "Next 30 days", next_90_days: "Next 90 days", next_quarter: "Next quarter",
};
const OPS_FOR: Record<FieldType, [string, string][]> = {
  text: [["eq", "is"], ["neq", "is not"], ["contains", "contains"], ["empty", "is empty"], ["not_empty", "is not empty"]],
  enum: [["eq", "is"], ["neq", "is not"], ["empty", "is empty"], ["not_empty", "is not empty"]],
  user: [["eq", "is"], ["neq", "is not"], ["empty", "is unassigned"], ["not_empty", "is assigned"]],
  number: [["gt", ">"], ["gte", "≥"], ["lt", "<"], ["lte", "≤"], ["eq", "="], ["empty", "is empty"], ["not_empty", "is not empty"]],
  money: [["gt", ">"], ["gte", "≥"], ["lt", "<"], ["lte", "≤"], ["empty", "is empty"], ["not_empty", "is not empty"]],
  date: [["gte", "on or after"], ["lt", "before"], ["empty", "is empty"], ["not_empty", "is not empty"]],
  time: [["gte", "on or after"], ["lt", "before"], ["empty", "is empty"], ["not_empty", "is not empty"]],
  bool: [["eq", "is"]],
};

/** Filters still being filled in (no value yet) are left out until they're complete. */
function runnable(spec: ReportSpec): ReportSpec {
  return {
    ...spec,
    filters: spec.filters.filter((f) => ["empty", "not_empty"].includes(f.op) || (f.value !== undefined && f.value !== "" && !(typeof f.value === "number" && Number.isNaN(f.value)))),
  };
}

const objKey = (o: { key: string; object_id?: string }) => (o.key === "records" ? `records:${o.object_id}` : o.key);

export function ReportsPage() {
  const { wid, canEdit, isAdmin, userId } = useWorkspace();
  const search = useSearch({ from: "/w/$wid/reports" });
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const features = useFeatures(wid);
  const members = useMembers(wid);
  const catalogQ = useQuery({ queryKey: ["w", wid, "reports", "catalog"], queryFn: () => api<{ catalog: ReportObjectInfo[]; currencies: string[] }>(`/w/${wid}/reports/catalog`) });
  const savedQ = useQuery({ queryKey: ["w", wid, "reports", "saved"], queryFn: () => api<{ items: Saved[] }>(`/w/${wid}/reports`).then((r) => r.items) });
  const [spec, setSpec] = useState<ReportSpec>(DEFAULT_SPEC);
  const [name, setName] = useState("");
  const saved = savedQ.data?.find((r) => r.id === search.report);

  // Opening a saved report loads its spec (only when a different report is opened,
  // so background refetches never overwrite unsaved edits).
  const [loadedId, setLoadedId] = useState<string | null>(null);
  useEffect(() => {
    if (saved && saved.id !== loadedId) {
      setSpec(saved.spec);
      setName(saved.name);
      setLoadedId(saved.id);
    }
    if (!search.report && loadedId) setLoadedId(null);
  }, [saved, loadedId, search.report]);

  const memberName = (id: string) => {
    const m = members.data?.members.find((x) => x.id === id);
    return m ? (m.name ?? m.email) : "Former member";
  };
  const catalog = catalogQ.data?.catalog ?? [];
  const obj = findObject(catalog, spec);
  const ready = runnable(spec);
  const specKey = JSON.stringify(ready);
  const result = useQuery({
    queryKey: ["w", wid, "reports", "run", specKey],
    queryFn: () => api<Result>(`/w/${wid}/reports/run`, { body: { spec: ready } }),
    enabled: !!obj,
    placeholderData: keepPreviousData,
    retry: false,
  });

  const ask = useMutation({
    mutationFn: (question: string) => api<{ spec: ReportSpec; result: Result }>(`/w/${wid}/reports/ask`, { body: { question } }),
    onSuccess: (r, question) => {
      qc.setQueryData(["w", wid, "reports", "run", JSON.stringify(r.spec)], r.result);
      setSpec(r.spec);
      setName(question.slice(0, 120));
      if (search.report) navigate({ to: "/w/$wid/reports", params: { wid }, search: {} });
    },
  });

  const save = useMutation({
    mutationFn: (asNew: boolean) =>
      saved && !asNew
        ? api<Saved>(`/w/${wid}/reports/${saved.id}`, { method: "PUT", body: { name, spec: runnable(spec) } })
        : api<Saved>(`/w/${wid}/reports`, { body: { name, spec: runnable(spec) } }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["w", wid, "reports", "saved"] });
      navigate({ to: "/w/$wid/reports", params: { wid }, search: { report: r.id } });
      toast({ message: "Report saved", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/reports/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["w", wid, "reports", "saved"] });
      navigate({ to: "/w/$wid/reports", params: { wid }, search: {} });
      setSpec(DEFAULT_SPEC);
      setName("");
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const canChange = saved && canEdit && (saved.created_by === userId || isAdmin);

  return (
    <div className="mx-auto grid max-w-6xl gap-6 p-4 md:p-8 lg:grid-cols-[220px_1fr]">
      <aside aria-label="Saved reports" className="space-y-2">
        <h1 className="text-xl font-semibold">Reports</h1>
        <Button
          size="sm"
          onClick={() => {
            navigate({ to: "/w/$wid/reports", params: { wid }, search: {} });
            setSpec(DEFAULT_SPEC);
            setName("");
          }}
        >
          New report
        </Button>
        <p className="pt-2 text-xs font-medium uppercase tracking-wide text-muted">Saved</p>
        {savedQ.data?.length ? (
          <ul className="space-y-0.5">
            {savedQ.data.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  onClick={() => navigate({ to: "/w/$wid/reports", params: { wid }, search: { report: r.id } })}
                  className={cx(
                    "w-full truncate rounded-md px-2 py-1.5 text-left text-sm hover:bg-surface-2",
                    r.id === search.report && "bg-accent-soft font-medium text-accent",
                  )}
                >
                  {r.name}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted">Nothing saved yet.</p>
        )}
      </aside>

      <div className="min-w-0 space-y-4">
        {features.data?.ai && <AskBox onAsk={(q) => ask.mutate(q)} pending={ask.isPending} error={ask.error?.message} />}

        {catalogQ.isLoading ? (
          <Skeleton className="h-40" />
        ) : (
          <Builder spec={spec} setSpec={setSpec} catalog={catalog} currencies={catalogQ.data?.currencies ?? []} members={members.data?.members ?? []} />
        )}

        <Card
          title={<span className="text-sm font-normal text-muted">{obj ? describeSpec(ready, catalog, memberName) : "Pick what to report on"}</span>}
          actions={result.isFetching && <span className="text-xs text-muted">Updating…</span>}
        >
          {result.error ? (
            <p role="alert" className="text-sm text-danger">
              {result.error instanceof ApiError ? result.error.message : "Couldn't run this report"}
            </p>
          ) : !result.data ? (
            <Skeleton className="h-48" />
          ) : (
            <ResultView spec={ready} r={result.data} labelOf={(l) => labelText(l, result.data!.label_type, spec, memberName)} />
          )}
        </Card>

        {canEdit && (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              save.mutate(!canChange);
            }}
          >
            <Field label="Report name">{(p) => <Input {...p} className="w-72" value={name} onChange={(e) => setName(e.target.value)} placeholder="Open pipeline by stage" />}</Field>
            <Button type="submit" variant="primary" loading={save.isPending} disabled={!name.trim() || !obj}>
              {canChange ? "Save changes" : "Save report"}
            </Button>
            {canChange && (
              <>
                <Button onClick={() => save.mutate(true)} disabled={!name.trim()}>
                  Save as new
                </Button>
                <Button variant="ghost" className="text-danger" onClick={() => confirm(`Delete "${saved!.name}"?`) && remove.mutate(saved!.id)}>
                  Delete
                </Button>
              </>
            )}
          </form>
        )}
      </div>
    </div>
  );
}

function AskBox({ onAsk, pending, error }: { onAsk: (q: string) => void; pending: boolean; error?: string }) {
  const [q, setQ] = useState("");
  const id = useId();
  return (
    <form
      className="rounded-[var(--radius-card)] border border-border bg-surface p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (q.trim()) onAsk(q.trim());
      }}
    >
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium">
        Ask a question
      </label>
      <div className="flex gap-2">
        <Input id={id} value={q} onChange={(e) => setQ(e.target.value)} placeholder="e.g. Won revenue by owner this quarter" maxLength={500} />
        <Button type="submit" variant="primary" loading={pending} disabled={q.trim().length < 3}>
          Ask
        </Button>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {EXAMPLES.map((ex) => (
          <button
            key={ex}
            type="button"
            className="rounded-full border border-border bg-bg px-2.5 py-0.5 text-xs text-muted hover:border-accent hover:text-fg"
            onClick={() => {
              setQ(ex);
              onAsk(ex);
            }}
          >
            {ex}
          </button>
        ))}
      </div>
      {error && (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      )}
      <p className="mt-2 text-xs text-muted">The answer is built from the report settings below, so you can check and adjust exactly what's counted.</p>
    </form>
  );
}

function Builder({
  spec,
  setSpec,
  catalog,
  currencies,
  members,
}: {
  spec: ReportSpec;
  setSpec: (s: ReportSpec) => void;
  catalog: ReportObjectInfo[];
  currencies: string[];
  members: { id: string; name: string | null; email: string }[];
}) {
  const obj = findObject(catalog, spec);
  const fields = obj?.fields ?? [];
  const numeric = fields.filter((f) => f.type === "number" || f.type === "money");
  const groupable = fields.filter((f) => f.type !== "number" && f.type !== "money");
  const dates = fields.filter((f) => f.type === "date" || f.type === "time");
  const groupField = fields.find((f) => f.key === spec.group_by?.field);
  const usesMoney = spec.object === "deals" && (numeric.find((f) => f.key === spec.measure.field)?.type === "money" || spec.filters.some((x) => fields.find((f) => f.key === x.field)?.type === "money"));
  const set = (patch: Partial<ReportSpec>) => setSpec({ ...spec, ...patch });

  const changeObject = (key: string) => {
    const [object, object_id] = key.split(":") as [ReportSpec["object"], string | undefined];
    const next = catalog.find((o) => objKey(o) === key);
    const has = (k?: string) => !!k && !!next?.fields.some((f) => f.key === k);
    setSpec({
      ...spec,
      object,
      object_id,
      measure: spec.measure.fn !== "count" && has(spec.measure.field) ? spec.measure : { fn: "count" },
      group_by: spec.group_by && has(spec.group_by.field) ? spec.group_by : null,
      filters: spec.filters.filter((f) => has(f.field)),
      date: spec.date && has(spec.date.field) ? spec.date : null,
    });
  };

  return (
    <Card title="Report settings">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Show">
          {(p) => (
            <Select
              {...p}
              value={spec.measure.fn}
              onChange={(e) => {
                const fn = e.target.value as ReportSpec["measure"]["fn"];
                set({ measure: fn === "count" ? { fn } : { fn, field: spec.measure.field ?? numeric[0]?.key } });
              }}
            >
              <option value="count">Count</option>
              {numeric.length > 0 && (
                <>
                  <option value="sum">Total</option>
                  <option value="avg">Average</option>
                  <option value="min">Lowest</option>
                  <option value="max">Highest</option>
                </>
              )}
            </Select>
          )}
        </Field>
        {spec.measure.fn !== "count" && (
          <Field label="Of field">
            {(p) => (
              <Select {...p} value={spec.measure.field ?? ""} onChange={(e) => set({ measure: { ...spec.measure, field: e.target.value } })}>
                {numeric.map((f) => (
                  <option key={f.key} value={f.key}>
                    {f.label}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}
        <Field label="Records">
          {(p) => (
            <Select {...p} value={obj ? objKey(obj) : spec.object} onChange={(e) => changeObject(e.target.value)}>
              {catalog.map((o) => (
                <option key={objKey(o)} value={objKey(o)}>
                  {o.label}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Group by">
          {(p) => (
            <Select
              {...p}
              value={spec.group_by?.field ?? ""}
              onChange={(e) => {
                const f = groupable.find((x) => x.key === e.target.value);
                set({
                  group_by: f ? { field: f.key, bucket: f.type === "date" || f.type === "time" ? "month" : undefined } : null,
                  chart: f ? "bar" : "number",
                });
              }}
            >
              <option value="">Nothing (one total)</option>
              {groupable.map((f) => (
                <option key={f.key} value={f.key}>
                  {f.label}
                </option>
              ))}
            </Select>
          )}
        </Field>
        {groupField && (groupField.type === "date" || groupField.type === "time") && (
          <Field label="Per">
            {(p) => (
              <Select {...p} value={spec.group_by?.bucket ?? "month"} onChange={(e) => set({ group_by: { field: groupField.key, bucket: e.target.value as (typeof BUCKETS)[number] } })}>
                {BUCKETS.map((b) => (
                  <option key={b} value={b}>
                    {b[0].toUpperCase() + b.slice(1)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}
        <Field label="Date">
          {(p) => (
            <Select
              {...p}
              value={spec.date?.field ?? ""}
              onChange={(e) => set({ date: e.target.value ? { field: e.target.value, range: spec.date?.range ?? "this_quarter" } : null })}
            >
              <option value="">Any time</option>
              {dates.map((f) => (
                <option key={f.key} value={f.key}>
                  {f.label}
                </option>
              ))}
            </Select>
          )}
        </Field>
        {spec.date && (
          <Field label="Period">
            {(p) => (
              <Select
                {...p}
                value={typeof spec.date!.range === "string" ? spec.date!.range : "this_quarter"}
                onChange={(e) => set({ date: { field: spec.date!.field, range: e.target.value as (typeof DATE_PRESETS)[number] } })}
              >
                {DATE_PRESETS.map((d) => (
                  <option key={d} value={d}>
                    {PRESET_LABEL[d]}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}
        {usesMoney && currencies.length > 1 && (
          <Field label="Currency">
            {(p) => (
              <Select {...p} value={spec.currency ?? currencies[0]} onChange={(e) => set({ currency: e.target.value })}>
                {currencies.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </Select>
            )}
          </Field>
        )}
      </div>

      <fieldset className="mt-4">
        <legend className="mb-2 text-sm font-medium">Filters</legend>
        <ul className="space-y-2">
          {spec.filters.map((flt, i) => {
            const f = fields.find((x) => x.key === flt.field);
            const update = (patch: Partial<(typeof spec.filters)[number]>) => set({ filters: spec.filters.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
            return (
              <li key={i} className="flex flex-wrap items-center gap-2">
                <Select
                  aria-label="Filter field"
                  className="w-48"
                  value={flt.field}
                  onChange={(e) => {
                    const nf = fields.find((x) => x.key === e.target.value)!;
                    update({ field: nf.key, op: OPS_FOR[nf.type][0][0] as never, value: nf.type === "bool" ? true : nf.values?.[0] });
                  }}
                >
                  {fields.map((x) => (
                    <option key={x.key} value={x.key}>
                      {x.label}
                    </option>
                  ))}
                </Select>
                {f && (
                  <Select aria-label="Condition" className="w-36" value={flt.op} onChange={(e) => update({ op: e.target.value as never })}>
                    {OPS_FOR[f.type].map(([v, l]) => (
                      <option key={v} value={v}>
                        {l}
                      </option>
                    ))}
                  </Select>
                )}
                {f && !["empty", "not_empty"].includes(flt.op) && <FilterValue field={f} value={flt.value} onChange={(value) => update({ value })} members={members} />}
                <Button size="sm" variant="ghost" aria-label="Remove filter" onClick={() => set({ filters: spec.filters.filter((_, j) => j !== i) })}>
                  ✕
                </Button>
              </li>
            );
          })}
        </ul>
        {fields.length > 0 && spec.filters.length < 10 && (
          <Button
            size="sm"
            className="mt-2"
            onClick={() => {
              const f = fields.find((x) => x.type === "enum") ?? fields[0];
              set({ filters: [...spec.filters, { field: f.key, op: OPS_FOR[f.type][0][0] as never, value: f.values?.[0] }] });
            }}
          >
            + Add filter
          </Button>
        )}
      </fieldset>
    </Card>
  );
}

function FilterValue({
  field,
  value,
  onChange,
  members,
}: {
  field: ReportField;
  value: unknown;
  onChange: (v: string | number | boolean) => void;
  members: { id: string; name: string | null; email: string }[];
}) {
  if (field.type === "user") {
    return (
      <Select aria-label="Value" className="w-44" value={String(value ?? "")} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose…</option>
        <option value="me">Me</option>
        {members.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name ?? m.email}
          </option>
        ))}
      </Select>
    );
  }
  if (field.type === "bool") {
    return (
      <Select aria-label="Value" className="w-24" value={value === false ? "false" : "true"} onChange={(e) => onChange(e.target.value === "true")}>
        <option value="true">Yes</option>
        <option value="false">No</option>
      </Select>
    );
  }
  if (field.values?.length) {
    return (
      <Select aria-label="Value" className="w-44" value={String(value ?? "")} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose…</option>
        {field.values.map((v) => (
          <option key={v} value={v}>
            {v}
          </option>
        ))}
      </Select>
    );
  }
  if (field.type === "date" || field.type === "time") {
    return <Input aria-label="Value" type="date" className="w-40" value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />;
  }
  if (field.type === "number" || field.type === "money") {
    return (
      <Input
        aria-label="Value"
        type="number"
        className="w-32"
        value={value === undefined ? "" : String(value)}
        onChange={(e) => onChange(Number(e.target.value))}
        placeholder={field.type === "money" ? "10000" : ""}
      />
    );
  }
  return <Input aria-label="Value" className="w-44" value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function labelText(label: string | null, type: FieldType | null, spec: ReportSpec, memberName: (id: string) => string): string {
  if (label === null || label === "") return type === "user" ? "Unassigned" : "(empty)";
  if (type === "user") return memberName(label);
  if (spec.group_by?.bucket === "month") {
    const [y, m] = label.split("-");
    return `${MONTHS[Number(m) - 1]} ${y}`;
  }
  if (type === "enum") return label[0].toUpperCase() + label.slice(1);
  return label;
}

function ResultView({ spec, r, labelOf }: { spec: ReportSpec; r: Result; labelOf: (l: string | null) => string }) {
  const fmt = useMemo(() => {
    if (r.value_type === "money") return (v: number) => money(Math.round(v), r.currency ?? "USD", true);
    if (r.value_type === "number") return (v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 1 });
    return (v: number) => Math.round(v).toLocaleString();
  }, [r]);
  const fullFmt = r.value_type === "money" ? (v: number) => money(Math.round(v), r.currency ?? "USD") : fmt;
  const totalLabel = spec.measure.fn === "count" ? "Total" : spec.measure.fn === "sum" ? "Total" : spec.measure.fn === "avg" ? "Overall average" : spec.measure.fn === "min" ? "Lowest" : "Highest";

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <p className="text-3xl font-semibold tabular-nums">{fullFmt(r.total.value)}</p>
        <p className="text-sm text-muted">
          {totalLabel}
          {spec.measure.fn !== "count" && ` across ${r.total.count.toLocaleString()} records`}
          {r.currency && <span className="ml-2"><Badge>{r.currency} only</Badge></span>}
        </p>
      </div>
      {spec.group_by &&
        (r.rows.length === 0 ? (
          <EmptyState title="No matching records" />
        ) : spec.group_by.bucket ? (
          <BarChart
            title="Over time"
            xKey="label"
            xLabel={spec.group_by.bucket[0].toUpperCase() + spec.group_by.bucket.slice(1)}
            data={r.rows.map((x) => ({ label: labelOf(x.label), value: x.value }))}
            series={[{ key: "value", label: "Value", color: "var(--color-series-1)" }]}
            format={fmt}
          />
        ) : (
          <HBars rows={r.rows.map((x) => ({ label: labelOf(x.label), value: x.value, count: x.count }))} format={fmt} full={fullFmt} showCount={spec.measure.fn !== "count"} />
        ))}
      {r.truncated && <p className="text-xs text-muted">Showing the top {spec.limit} groups.</p>}
    </div>
  );
}

/**
 * Horizontal bars for categories (long labels read left to right). One series:
 * thin bars from a shared baseline, values in text ink, a tooltip on hover/focus,
 * and a table view.
 */
function HBars({ rows, format, full, showCount }: { rows: { label: string; value: number; count: number }[]; format: (v: number) => string; full: (v: number) => string; showCount: boolean }) {
  const [table, setTable] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <figure className="min-w-0">
      <figcaption className="mb-2 flex justify-end">
        <button type="button" className="text-xs text-accent hover:underline" onClick={() => setTable((t) => !t)} aria-pressed={table}>
          {table ? "Chart" : "Table"}
        </button>
      </figcaption>
      {table ? (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-muted">
              <th className="py-1 font-medium">Group</th>
              <th className="py-1 text-right font-medium">Value</th>
              {showCount && <th className="py-1 text-right font-medium">Records</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className="border-t border-border">
                <td className="py-1">{r.label}</td>
                <td className="py-1 text-right tabular-nums">{full(r.value)}</td>
                {showCount && <td className="py-1 text-right tabular-nums">{r.count}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <ul className="space-y-[2px]" onPointerLeave={() => setHover(null)}>
          {rows.map((r, i) => (
            <li
              key={i}
              tabIndex={0}
              aria-label={`${r.label}: ${full(r.value)}${showCount ? `, ${r.count} records` : ""}`}
              className="relative grid grid-cols-[minmax(80px,180px)_1fr_auto] items-center gap-3 rounded-sm px-1 py-1 outline-offset-2 hover:bg-surface-2/60 focus-visible:bg-surface-2/60"
              onPointerEnter={() => setHover(i)}
              onFocus={() => setHover(i)}
              onBlur={() => setHover(null)}
            >
              <span className="truncate text-sm" title={r.label}>
                {r.label}
              </span>
              <span className="h-4">
                <span
                  className="block h-full rounded-r-[4px]"
                  style={{ width: `${(r.value / max) * 100}%`, minWidth: r.value > 0 ? 2 : 0, background: "var(--color-series-1)" }}
                />
              </span>
              <span className="text-right text-sm tabular-nums">{format(r.value)}</span>
              {hover === i && (
                <span role="tooltip" className="pointer-events-none absolute right-16 top-full z-10 mt-1 whitespace-nowrap rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs shadow-lg">
                  <span className="text-muted">{r.label}: </span>
                  {full(r.value)}
                  {showCount && <span className="text-muted"> · {r.count} records</span>}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </figure>
  );
}
