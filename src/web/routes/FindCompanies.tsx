import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { invalidateRecords } from "../lib/hooks";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { formatPhone } from "../../shared/directory";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, cx, EmptyState, Input, openRowLink, QueryError, ROW_LINK, Select, Skeleton, useToast } from "../components/ui";
import { api } from "../lib/api";
import { useDebouncedState } from "./ListPage";
import { externalLink } from "../../shared/links";

interface Facets {
  state: string;
  states: { state: string; places: number; release: string }[];
  categories: { category: string; label: string; n: number }[];
  cities: { city_key: string; city: string; n: number }[];
  attribution: string;
}
interface Listing {
  id: string;
  name: string;
  category_label: string;
  website: string | null;
  domain: string | null;
  phone: string | null;
  email: string | null;
  street: string | null;
  city: string | null;
  state: string | null;
  postal_code: string | null;
  low_confidence: number;
  company_id: string | null;
}

/** Search open business listings and add them to the CRM as companies. */
export function FindCompaniesPage() {
  const { wid, canEdit } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const [q, dq, setQ] = useDebouncedState("", 300);
  const [city, setCity] = useState("");
  const [category, setCategory] = useState("");
  const [website, setWebsite] = useState(false);
  const [phone, setPhone] = useState(false);
  const [unverified, setUnverified] = useState(false);
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [prevDq, setPrevDq] = useState(dq);
  if (prevDq !== dq) {
    setPrevDq(dq);
    setPage(0);
    setSelected(new Set());
  }
  const resetPage = () => {
    setPage(0);
    setSelected(new Set());
  };

  const facets = useQuery({ queryKey: ["directory", "facets", "MN"], queryFn: () => api<Facets>(`/w/${wid}/directory/facets?state=MN`), staleTime: 60 * 60_000 });
  const params = new URLSearchParams(
    Object.entries({ q: dq.trim(), city, category, website: website ? "1" : "", phone: phone ? "1" : "", unverified: unverified ? "1" : "", page: page ? String(page) : "" }).filter(
      ([, v]) => v,
    ) as [string, string][],
  );

  const results = useQuery({
    queryKey: ["w", wid, "directory", params.toString()],
    queryFn: () => api<{ items: Listing[]; page: number; has_more: boolean }>(`/w/${wid}/directory/search?${params}`),
    placeholderData: keepPreviousData,
  });

  const add = useMutation({
    mutationFn: (ids: string[]) => api<{ added: number; linked: number }>(`/w/${wid}/directory/add`, { body: { ids } }),
    onSuccess: (r) => {
      setSelected(new Set());
      invalidateRecords(qc, wid);
      const parts = [r.added && `${r.added} added to your CRM`, r.linked && `${r.linked} already there (details filled in)`].filter(Boolean);
      toast({ message: parts.join(", ") || "Nothing to add", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const items = results.data?.items ?? [];
  const addable = items.filter((x) => !x.company_id);
  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const mn = facets.data?.states.find((s) => s.state === "MN");

  return (
    <div className="flex h-full flex-col">
      <header className="space-y-3 border-b border-border px-4 py-3">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <h1 className="text-lg font-semibold">Find companies</h1>
          {mn && <p className="text-sm text-muted">{mn.places.toLocaleString()} Minnesota businesses from open data</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input type="search" aria-label="Search businesses" placeholder="Name, type or city…" className="w-full sm:w-64" value={q} onChange={(e) => setQ(e.target.value)} />
          <Select
            aria-label="City"
            className="w-full sm:w-48"
            value={city}
            onChange={(e) => {
              setCity(e.target.value);
              resetPage();
            }}
          >
            <option value="">All cities</option>
            {facets.data?.cities.map((c) => (
              <option key={c.city_key} value={c.city_key}>
                {c.city} ({c.n.toLocaleString()})
              </option>
            ))}
          </Select>
          <Select
            aria-label="Category"
            className="w-full sm:w-56"
            value={category}
            onChange={(e) => {
              setCategory(e.target.value);
              resetPage();
            }}
          >
            <option value="">All categories</option>
            {facets.data?.categories.map((c) => (
              <option key={c.category} value={c.category}>
                {c.label} ({c.n.toLocaleString()})
              </option>
            ))}
          </Select>
          <label className="flex items-center gap-1.5 text-sm text-muted">
            <input
              type="checkbox"
              checked={website}
              onChange={(e) => {
                setWebsite(e.target.checked);
                resetPage();
              }}
            />{" "}
            Has website
          </label>
          <label className="flex items-center gap-1.5 text-sm text-muted">
            <input
              type="checkbox"
              checked={phone}
              onChange={(e) => {
                setPhone(e.target.checked);
                resetPage();
              }}
            />{" "}
            Has phone
          </label>
          <label className="flex items-center gap-1.5 text-sm text-muted" title="Listings the source is less sure still exist">
            <input
              type="checkbox"
              checked={unverified}
              onChange={(e) => {
                setUnverified(e.target.checked);
                resetPage();
              }}
            />{" "}
            Include unverified
          </label>
          {canEdit && (
            <Button variant="primary" className="ml-auto" disabled={!selected.size} loading={add.isPending} onClick={() => add.mutate([...selected])}>
              Add {selected.size || ""} to CRM
            </Button>
          )}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-auto">
        {facets.error && (
          <QueryError className="m-4" error={facets.error} retry={() => facets.refetch()} title="Couldn't load the city and category filters" />
        )}
        {results.isLoading ? (
          <ResultsSkeleton />
        ) : results.error && !results.data ? (
          <QueryError className="m-4" error={results.error} retry={() => results.refetch()} title="Couldn't search the directory" />
        ) : items.length === 0 ? (
          <div className="p-4">
            <EmptyState title="No businesses match">Try a shorter search or fewer filters.</EmptyState>
          </div>
        ) : (
          <>
          {results.error && (
            <p role="alert" className="border-b border-border px-4 py-2 text-xs text-danger">
              Couldn't refresh the results: {results.error.message}
            </p>
          )}
          <table aria-busy={results.isPlaceholderData || undefined} className={`w-full text-sm transition-opacity ${results.isPlaceholderData ? "opacity-60" : ""}`}>
            <thead className="sticky top-0 bg-surface text-left text-xs text-muted">
              <tr>
                <th className="w-8 px-3 py-2">
                  {canEdit && (
                    <input
                      type="checkbox"
                      aria-label="Select all on this page"
                      checked={addable.length > 0 && addable.every((x) => selected.has(x.id))}
                      onChange={(e) => setSelected(e.target.checked ? new Set(addable.map((x) => x.id)) : new Set())}
                    />
                  )}
                </th>
                <th className="px-2 py-2 font-medium">Business</th>
                <th className="hidden px-2 py-2 font-medium md:table-cell">Address</th>
                <th className="hidden px-2 py-2 font-medium sm:table-cell">Phone</th>
                <th className="hidden px-2 py-2 font-medium lg:table-cell">Website</th>
                <th className="px-3 py-2 text-right font-medium">CRM</th>
              </tr>
            </thead>
            <tbody>
              {items.map((x) => (
                <tr
                  key={x.id}
                  // In the CRM: the row opens the company. Not yet: the row ticks its checkbox.
                  onClick={(e) => {
                    if (x.company_id) return openRowLink(e);
                    if (!canEdit || (e.target as HTMLElement).closest("a, button, input, label") || window.getSelection()?.toString()) return;
                    toggle(x.id);
                  }}
                  className={cx("border-t border-border align-top hover:bg-surface-2/50", (x.company_id || canEdit) && ROW_LINK, selected.has(x.id) && "bg-accent-soft/40")}
                >
                  <td className="px-3 py-2">
                    {canEdit && !x.company_id && <input type="checkbox" aria-label={`Select ${x.name}`} checked={selected.has(x.id)} onChange={() => toggle(x.id)} />}
                  </td>
                  <td className="px-2 py-2">
                    <p className="font-medium">{x.name}</p>
                    <p className="text-xs text-muted">
                      {x.category_label}
                      {x.low_confidence ? " · unverified" : ""}
                      <span className="md:hidden"> · {x.city}</span>
                    </p>
                  </td>
                  <td className="hidden px-2 py-2 text-muted md:table-cell">
                    {x.street}
                    {x.street && <br />}
                    {[x.city, x.state].filter(Boolean).join(", ")} {x.postal_code?.slice(0, 5)}
                  </td>
                  <td className="hidden whitespace-nowrap px-2 py-2 sm:table-cell">{x.phone ? <a className="hover:underline" href={`tel:${x.phone}`}>{formatPhone(x.phone)}</a> : <span className="text-muted">—</span>}</td>
                  <td className="hidden px-2 py-2 lg:table-cell">
                    {externalLink(x.website, { allowHttp: true }) ? (
                      <a className="text-accent hover:underline" href={externalLink(x.website, { allowHttp: true })!} target="_blank" rel="noopener noreferrer nofollow">
                        {x.domain} ↗
                      </a>
                    ) : (
                      <span className="text-muted">—</span>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">
                    {x.company_id ? (
                      <Link to="/w/$wid/$type/$id" params={{ wid, type: "companies", id: x.company_id }} className="hover:underline" data-row-link>
                        <Badge tone="success">In CRM</Badge>
                      </Link>
                    ) : (
                      canEdit && (
                        <Button size="sm" onClick={() => add.mutate([x.id])} disabled={add.isPending}>
                          Add
                        </Button>
                      )
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </>
        )}
      </div>

      <footer className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2 text-xs text-muted">
        <span className="min-w-0 flex-1">{facets.data?.attribution} {mn && `Release ${mn.release}.`}</span>
        <Button size="sm" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
          Previous
        </Button>
        <span>Page {page + 1}</span>
        <Button size="sm" disabled={!results.data?.has_more} onClick={() => setPage((p) => p + 1)}>
          Next
        </Button>
      </footer>
    </div>
  );
}

/** Same header and row rhythm as the results table, so rows don't jump when they arrive. */
function ResultsSkeleton() {
  return (
    <div aria-hidden data-skeleton className="text-sm">
      <div className="flex gap-4 bg-surface px-3 py-2.5">
        <Skeleton className="h-3 w-4" />
        <Skeleton className="h-3 w-20" />
        <Skeleton className="hidden h-3 w-24 md:block" />
        <Skeleton className="hidden h-3 w-16 sm:block" />
        <Skeleton className="ml-auto h-3 w-10" />
      </div>
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className="flex items-start gap-4 border-t border-border px-3 py-2.5">
          <Skeleton className="mt-0.5 size-4" />
          <div className="w-1/3 min-w-40 space-y-1.5">
            <Skeleton className="h-4 w-4/5" />
            <Skeleton className="h-3 w-1/2" />
          </div>
          <div className="hidden w-1/4 space-y-1.5 md:block">
            <Skeleton className="h-3 w-3/4" />
            <Skeleton className="h-3 w-1/2" />
          </div>
          <Skeleton className="hidden h-3 w-24 sm:block" />
          <Skeleton className="ml-auto h-8 w-14" />
        </div>
      ))}
    </div>
  );
}
