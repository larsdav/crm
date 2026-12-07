import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { dealSignals } from "../../shared/health";
import { api, type Rec } from "../lib/api";
import { relative } from "../lib/format";
import { invalidateRecords, useFeatures } from "../lib/hooks";
import { useWorkspace } from "./Shell";
import { IconSparkles } from "./Icons";
import { Badge, Button, Card, Input, Skeleton, useToast } from "./ui";
import { httpsOnly } from "../../shared/links";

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
      title={<span className="inline-flex items-center gap-1.5"><IconSparkles size={14} className="text-accent" /> Catch me up</span>}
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

const FIELD_LABEL: Record<string, string> = {
  description: "About", title: "Title", phone: "Phone", industry: "Industry", size: "Size", name: "Name",
  domain: "Domain", street: "Street", city: "City", state: "State", postal_code: "ZIP",
};
const SUGGESTION_SOURCE: Record<string, string> = { website: "their website", sec: "SEC EDGAR", nonprofit: "IRS nonprofit records", sam: "SAM.gov" };

interface Suggestion {
  id: string;
  kind: "update_field" | "create_task";
  payload: { field?: string; value?: string; title?: string; due_in_days?: number | null; source?: string };
  created_at: number;
}

/** Suggestions from captured emails and the company's website. Nothing changes until someone accepts. */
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
    onSuccess: () => invalidateRecords(qc, wid),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  if (!q.data?.items.length) return null;
  return (
    <Card title={<span className="inline-flex items-center gap-1.5"><IconSparkles size={14} className="text-accent" /> Suggestions <Badge tone="accent">{q.data.items.length}</Badge></span>}>
      <ul className="space-y-2">
        {q.data.items.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="min-w-0 flex-1">
              {s.kind === "update_field" ? (
                <>
                  Set <strong>{FIELD_LABEL[s.payload.field ?? ""] ?? s.payload.field}</strong> to “
                  <span title={s.payload.value}>{(s.payload.value ?? "").length > 220 ? `${s.payload.value!.slice(0, 220)}…` : s.payload.value}</span>”
                  <span className="text-xs text-muted"> · from {SUGGESTION_SOURCE[s.payload.source ?? ""] ?? "an email"}</span>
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

interface Enrichment {
  error?: string;
  url?: string;
  name?: string | null;
  size?: string | null;
  founded?: string | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  industry?: string | null;
  links?: Record<string, string>;
  rendered?: "fetch" | "browser";
  fetched_at: number;
}

const LINK_LABEL: Record<string, string> = {
  linkedin: "LinkedIn", twitter: "X / Twitter", facebook: "Facebook", instagram: "Instagram", youtube: "YouTube", github: "GitHub", crunchbase: "Crunchbase",
};

/** What the company's own website says: looked up automatically when a domain is added, or on demand. */
export function CompanyWebsite({ company }: { company: Rec }) {
  const { wid, canEdit } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const e = company.enrichment as Enrichment | null;
  const lookup = useMutation({
    mutationFn: () => api<{ suggestions: number; company: Rec }>(`/w/${wid}/companies/${company.id}/enrich`, { method: "POST" }),
    onSuccess: (r) => {
      invalidateRecords(qc, wid);
      const failed = (r.company.enrichment as Enrichment | null)?.error;
      toast({
        message: failed ? "Couldn't read their website" : r.suggestions ? `${r.suggestions} suggestion${r.suggestions === 1 ? "" : "s"} from their website` : "Website checked: nothing new to suggest",
        tone: "info",
      });
    },
    onError: (err) => toast({ message: err.message, tone: "error" }),
  });
  if (!company.domain) return null;
  const links = Object.entries(e?.links ?? {}).filter(([, u]) => httpsOnly(u));
  const facts = e && !e.error ? ([
    ["Employees", e.size],
    ["Founded", e.founded],
    ["Phone", e.phone],
    ["Email", e.email],
    ["Address", e.address],
  ] as const).filter(([, v]) => v) : [];
  return (
    <Card
      title="From their website"
      actions={
        canEdit && (
          <Button size="sm" onClick={() => lookup.mutate()} loading={lookup.isPending}>
            {e ? "Check again" : "Look up"}
          </Button>
        )
      }
    >
      {!e ? (
        <p className="text-sm text-muted">Not looked up yet. This happens automatically a few seconds after a domain is added.</p>
      ) : e.error ? (
        <p className="text-sm text-muted">{e.error}.</p>
      ) : (
        <div className="space-y-2 text-sm">
          {facts.length > 0 && (
            <dl className="grid grid-cols-[90px_1fr] gap-x-2 gap-y-1">
              {facts.map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-muted">{k}</dt>
                  <dd className="min-w-0 break-words">
                    {k === "Phone" ? <a className="text-accent hover:underline" href={`tel:${v}`}>{v}</a> : k === "Email" ? <a className="text-accent hover:underline" href={`mailto:${v}`}>{v}</a> : v}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          {links.length > 0 && (
            <ul className="flex flex-wrap gap-x-3 gap-y-1">
              {links.map(([k, u]) => (
                <li key={k}>
                  <a className="text-accent hover:underline" href={httpsOnly(u)!} target="_blank" rel="noopener noreferrer nofollow">
                    {LINK_LABEL[k] ?? k} ↗
                  </a>
                </li>
              ))}
            </ul>
          )}
          {!facts.length && !links.length && <p className="text-muted">The website didn't list any details we could use.</p>}
        </div>
      )}
      {e && (
        <p className="mt-3 text-xs text-muted">
          Checked {relative(e.fetched_at)}
          {e.rendered === "browser" && " · rendered in a browser"}
          {httpsOnly(e.url) && (
            <>
              {" · "}
              <a className="hover:underline" href={httpsOnly(e.url)!} target="_blank" rel="noopener noreferrer nofollow">
                {new URL(e.url!).hostname}
              </a>
            </>
          )}
        </p>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ public records

type RecordSource = "sec" | "nonprofit" | "sam";
const SOURCES: { key: RecordSource; label: string; what: string }[] = [
  { key: "sec", label: "SEC EDGAR", what: "Publicly traded companies" },
  { key: "nonprofit", label: "IRS nonprofit records", what: "Tax-exempt organizations, via ProPublica" },
  { key: "sam", label: "SAM.gov", what: "Federal contractors" },
];
interface Candidate {
  source: RecordSource;
  id: string;
  name: string;
  detail: string;
  city: string | null;
  state: string | null;
}
interface PublicRecord {
  id: string;
  name: string;
  url: string;
  facts: { label: string; value: string; href?: string }[];
  fetched_at: number;
}
type SourceResult = { items: Candidate[] } | { error: string } | { disabled: string };

/**
 * Public records (SEC filings, IRS nonprofit records, federal contractor
 * registrations), looked up on demand. A person picks the right match; only
 * that one record is saved on the company.
 */
export function PublicRecords({ company }: { company: Rec }) {
  const { wid, canEdit } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const linked = (company.public_records ?? {}) as Partial<Record<RecordSource, PublicRecord>>;
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [submitted, setSubmitted] = useState<string | null>(null);
  const search = useQuery({
    queryKey: ["w", wid, "public-records", company.id, submitted],
    queryFn: () =>
      api<{ query: { name: string; state: string | null }; sources: Record<RecordSource, SourceResult> }>(
        `/w/${wid}/companies/${company.id}/public-records/search${submitted ? `?${new URLSearchParams({ q: submitted })}` : ""}`,
      ),
    enabled: open,
    staleTime: 10 * 60_000,
    retry: false,
  });
  const link = useMutation({
    mutationFn: (c: Candidate) => api<{ suggestions: number }>(`/w/${wid}/companies/${company.id}/public-records`, { body: { source: c.source, id: c.id } }),
    onSuccess: (r, c) => {
      invalidateRecords(qc, wid);
      setOpen(false);
      toast({ message: `Linked to ${c.name}${r.suggestions ? `: ${r.suggestions} suggestion${r.suggestions === 1 ? "" : "s"} below` : ""}`, tone: "info" });
    },
    onError: (err) => toast({ message: err.message, tone: "error" }),
  });
  const unlink = useMutation({
    mutationFn: (source: RecordSource) => api(`/w/${wid}/companies/${company.id}/public-records/${source}`, { method: "DELETE" }),
    onSuccess: () => invalidateRecords(qc, wid),
    onError: (err) => toast({ message: err.message, tone: "error" }),
  });
  const linkedSources = SOURCES.filter((s) => linked[s.key]);
  return (
    <Card
      title="Public records"
      actions={
        canEdit && (
          <Button size="sm" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
            {open ? "Close" : linkedSources.length ? "Find more" : "Find"}
          </Button>
        )
      }
    >
      {linkedSources.length === 0 && !open && (
        <p className="text-sm text-muted">Not linked. Find this company in SEC filings, IRS nonprofit records or SAM.gov to see its registrations and filings.</p>
      )}
      <div className="space-y-4">
        {linkedSources.map((s) => {
          const r = linked[s.key]!;
          return (
            <div key={s.key} className="text-sm">
              <div className="mb-1 flex items-center gap-2">
                <Badge tone="accent">{s.label}</Badge>
                {httpsOnly(r.url) ? (
                  <a className="min-w-0 flex-1 truncate font-medium hover:underline" href={httpsOnly(r.url)!} target="_blank" rel="noopener noreferrer">
                    {r.name} ↗
                  </a>
                ) : (
                  <span className="min-w-0 flex-1 truncate font-medium">{r.name}</span>
                )}
                {canEdit && (
                  <Button size="sm" variant="ghost" loading={unlink.isPending && unlink.variables === s.key} onClick={() => unlink.mutate(s.key)}>
                    Unlink
                  </Button>
                )}
              </div>
              <dl className="grid grid-cols-[minmax(90px,140px)_1fr] gap-x-2 gap-y-1">
                {r.facts.map((f) => {
                  const safeHref = httpsOnly(f.href);
                  return (
                    <div key={f.label} className="contents">
                      <dt className="text-muted">{f.label}</dt>
                      <dd className="min-w-0 break-words">
                        {safeHref ? (
                          <a className="text-accent hover:underline" href={safeHref} target="_blank" rel="noopener noreferrer">
                            {f.value} ↗
                          </a>
                        ) : (
                          f.value
                        )}
                      </dd>
                    </div>
                  );
                })}
              </dl>
              <p className="mt-1 text-xs text-muted">Checked {relative(r.fetched_at)}</p>
            </div>
          );
        })}
        {open && (
          <div className={linkedSources.length ? "border-t border-border pt-4" : undefined}>
            <form
              className="mb-3 flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                setSubmitted(q.trim().length >= 2 ? q.trim() : null);
              }}
            >
              <Input aria-label="Name to search public records for" placeholder={String(company.name)} value={q} onChange={(e) => setQ(e.target.value)} />
              <Button type="submit" loading={search.isFetching}>
                Search
              </Button>
            </form>
            {search.isPending ? (
              <Skeleton className="h-24" />
            ) : search.error ? (
              <p role="alert" className="text-sm text-danger">
                {search.error.message}
              </p>
            ) : (
              <div className="space-y-3">
                <p className="text-xs text-muted">
                  Results for “{search.data.query.name}”{search.data.query.state && ` in ${search.data.query.state}`}. Pick the one that is this company.
                </p>
                {SOURCES.map((s) => {
                  const r = search.data.sources[s.key];
                  return (
                    <section key={s.key} aria-label={s.label}>
                      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">
                        {s.label} <span className="font-normal normal-case tracking-normal">· {s.what}</span>
                      </h3>
                      {"disabled" in r ? (
                        <p className="text-sm text-muted">{r.disabled}</p>
                      ) : "error" in r ? (
                        <p className="text-sm text-danger">{r.error}</p>
                      ) : r.items.length === 0 ? (
                        <p className="text-sm text-muted">No matches.</p>
                      ) : (
                        <ul className="divide-y divide-border">
                          {r.items.map((c) => (
                            <li key={c.id} className="flex items-center gap-2 py-1.5 text-sm">
                              <span className="min-w-0 flex-1">
                                <span className="block truncate font-medium">{c.name}</span>
                                <span className="block truncate text-xs text-muted">{[c.detail, [c.city, c.state].filter(Boolean).join(", ")].filter(Boolean).join(" · ")}</span>
                              </span>
                              {linked[s.key]?.id === c.id ? (
                                <Badge tone="success">Linked</Badge>
                              ) : (
                                <Button size="sm" loading={link.isPending && link.variables?.id === c.id} disabled={link.isPending} onClick={() => link.mutate(c)}>
                                  {linked[s.key] ? "Replace" : "Link"}
                                </Button>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </section>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}
