import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { errorText } from "../lib/formErrors";
import { useDocumentTitle } from "../lib/title";
import { invalidateRecords, useCan } from "../lib/hooks";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { type FormEvent, useEffect, useMemo, useState } from "react";
// Before the shared quote schemas are created: zod's JIT probes eval(), which the CSP forbids.
import { computeTotals, formatPct, formatQty, type QuoteStatus } from "../../shared/quote-math";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, Dialog, EmptyState, Field, Input, QueryError, Select, Skeleton, SkeletonCard, Textarea, useConfirm, useCopy, useToast } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { STATUS_LABEL, STATUS_TONE } from "./DealQuotes";
import { date, money } from "../lib/format";
import { MoneyInput } from "../components/MoneyInput";

export interface Product {
  id: string;
  name: string;
  sku: string | null;
  description: string | null;
  unit_price_minor: number;
  currency: string;
  active: number;
}
/** Names for the server's error paths, so a failed save says which part of the quote is wrong. */
const QUOTE_LABELS: Record<string, string> = {
  title: "Title",
  valid_until: "Valid until",
  discount_bp: "Discount",
  tax_bp: "Tax",
  tax_label: "Tax label",
  notes: "Notes",
  terms: "Terms",
  lines: "Line items",
};

interface Line {
  product_id: string | null;
  name: string;
  description: string | null;
  quantity_milli: number;
  unit_price_minor: number;
  discount_bp: number;
}
interface QuoteFull {
  id: string;
  number: number;
  deal_id: string;
  deal_name: string;
  deal_person_id: string | null;
  title: string | null;
  status: QuoteStatus;
  currency: string;
  valid_until: string | null;
  discount_bp: number;
  tax_bp: number;
  tax_label: string | null;
  notes: string | null;
  terms: string | null;
  bill_to: { company_name?: string | null; person_name?: string | null; person_email?: string | null };
  total_minor: number;
  sent_at: number | null;
  sent_to: string | null;
  decided_at?: number | null;
  share_enabled?: number | boolean;
  accepted_by_name?: string | null;
  accepted_by_email?: string | null;
  accepted_note?: string | null;
  signature_type?: "typed" | "drawn" | null;
  signature_data?: string | null;
  signature_hash?: string | null;
  revision_group_id?: string | null;
  revision_number?: number;
  expiry_nudged_at?: number | null;
  version: number;
  lines: (Line & { id: string; total_minor: number })[];
}


// Text <-> integer helpers: money in minor units, quantities in thousandths, percentages in basis points.
const safeNum = (s: string) => {
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
};
const toMinor = (s: string) => Math.round(safeNum(s) * 100);
const toMilli = (s: string) => Math.round(safeNum(s) * 1000);
const toBp = (s: string) => Math.round(safeNum(s) * 100);
const fromMinor = (n: number) => (n / 100).toFixed(2);
const fromBp = (n: number) => (n ? String(n / 100) : "");

/** Editable copy of a quote; numbers kept as typed text until saved. */
interface Draft {
  title: string;
  valid_until: string;
  discount: string;
  tax: string;
  tax_label: string;
  notes: string;
  terms: string;
  lines: { key: string; product_id: string | null; name: string; description: string; qty: string; price: string; discount: string }[];
}
const toDraft = (q: QuoteFull): Draft => ({
  title: q.title ?? "",
  valid_until: q.valid_until ?? "",
  discount: fromBp(q.discount_bp),
  tax: fromBp(q.tax_bp),
  tax_label: q.tax_label ?? "",
  notes: q.notes ?? "",
  terms: q.terms ?? "",
  lines: q.lines.map((l) => ({
    key: l.id,
    product_id: l.product_id,
    name: l.name,
    description: l.description ?? "",
    qty: String(l.quantity_milli / 1000),
    price: fromMinor(l.unit_price_minor),
    discount: fromBp(l.discount_bp),
  })),
});
const draftLines = (d: Draft): Line[] =>
  d.lines.map((l) => ({
    product_id: l.product_id,
    name: l.name.trim(),
    description: l.description.trim() || null,
    quantity_milli: toMilli(l.qty),
    unit_price_minor: toMinor(l.price),
    discount_bp: toBp(l.discount),
  }));

export function QuotePage() {
  const { wid, qid } = useParams({ from: "/w/$wid/quotes/$qid" });
  const { canEdit, role } = useWorkspace();
  const canSend = useCan(wid, role, "send_email") && canEdit;
  const canDelete = useCan(wid, role, "delete") && canEdit;
  const qc = useQueryClient();
  const toast = useToast();
  const copy = useCopy();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const key = ["w", wid, "quote", qid];
  const q = useQuery({ queryKey: key, queryFn: () => api<QuoteFull>(`/w/${wid}/quotes/${qid}`) });
  useDocumentTitle(q.data ? `Q-${q.data.number}` : null);
  const revisions = useQuery({
    queryKey: ["w", wid, "quote-revisions", qid],
    queryFn: () =>
      api<{ items: { id: string; number: number; revision_number: number; status: QuoteFull["status"]; currency: string; total_minor: number; created_at: number }[] }>(
        `/w/${wid}/quotes/${qid}/revisions`,
      ).then((r) => r.items),
  });
  const products = useQuery({ queryKey: ["w", wid, "products"], queryFn: () => api<{ items: Product[] }>(`/w/${wid}/products`).then((r) => r.items) });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [dirty, setDirty] = useState(false);
  const [sending, setSending] = useState(false);
  const [shareUrl, setShareUrl] = useState<string | null>(null);

  // Reset draft when switching quotes so unsaved edits never leak across routes.
  useEffect(() => {
    setDraft(null);
    setDirty(false);
    setShareUrl(null);
  }, [wid, qid]);

  // Load (or reload after a save) unless the user has unsaved edits.
  useEffect(() => {
    if (q.data && !dirty) setDraft(toDraft(q.data));
  }, [q.data, dirty]);

  const editable = canEdit && q.data?.status === "draft";
  const totals = useMemo(() => (draft ? computeTotals(draftLines(draft), toBp(draft.discount), toBp(draft.tax)) : null), [draft]);
  const update = (patch: Partial<Draft>) => {
    setDraft((d) => (d ? { ...d, ...patch } : d));
    setDirty(true);
  };
  const updateLine = (i: number, patch: Partial<Draft["lines"][number]>) => update({ lines: draft!.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) });

  const save = useMutation({
    mutationFn: () =>
      api<QuoteFull>(`/w/${wid}/quotes/${qid}`, {
        method: "PATCH",
        version: q.data!.version,
        body: {
          title: draft!.title.trim() || null,
          valid_until: draft!.valid_until || null,
          discount_bp: toBp(draft!.discount),
          tax_bp: toBp(draft!.tax),
          tax_label: draft!.tax_label.trim() || null,
          notes: draft!.notes.trim() || null,
          terms: draft!.terms.trim() || null,
          lines: draftLines(draft!),
        },
      }),
    onSuccess: (data) => {
      qc.setQueryData(key, data);
      setDirty(false);
      qc.invalidateQueries({ queryKey: ["w", wid, "deals"] });
      toast({ message: "Quote saved", tone: "info" });
    },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) qc.invalidateQueries({ queryKey: key });
      toast({ message: errorText(e, QUOTE_LABELS), tone: "error" });
    },
  });
  const status = useMutation({
    mutationFn: (s: "accepted" | "declined" | "sent") => api<QuoteFull>(`/w/${wid}/quotes/${qid}/status`, { body: { status: s } }),
    onSuccess: (data) => {
      qc.setQueryData(key, data);
      invalidateRecords(qc, wid);
      toast({ message: data.status === "accepted" ? "Accepted. The deal's amount now matches this quote." : `Marked ${data.status}`, tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const duplicate = useMutation({
    mutationFn: () => api<QuoteFull>(`/w/${wid}/quotes/${qid}/duplicate`, { method: "POST" }),
    onSuccess: (data) => {
      invalidateRecords(qc, wid);
      navigate({ to: "/w/$wid/quotes/$qid", params: { wid, qid: data.id } });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const revise = useMutation({
    mutationFn: () => api<QuoteFull>(`/w/${wid}/quotes/${qid}/revise`, { method: "POST" }),
    onSuccess: (data) => {
      invalidateRecords(qc, wid);
      qc.invalidateQueries({ queryKey: ["w", wid, "quote-revisions"] });
      toast({ message: `Created revision v${data.revision_number ?? 2}`, tone: "info" });
      navigate({ to: "/w/$wid/quotes/$qid", params: { wid, qid: data.id } });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  /** Fetch first so a rendering problem shows as a message, not a raw error page. */
  const download = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/w/${wid}/quotes/${qid}/pdf`, { credentials: "same-origin" });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.detail ?? `Download failed (${res.status})`);
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? `Q-${q.data?.number}.pdf`;
      const url = URL.createObjectURL(await res.blob());
      const a = Object.assign(document.createElement("a"), { href: url, download: name });
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const remove = useMutation({
    mutationFn: () => api(`/w/${wid}/quotes/${qid}`, { method: "DELETE" }),
    onSuccess: () => {
      invalidateRecords(qc, wid);
      navigate({ to: "/w/$wid/$type/$id", params: { wid, type: "deals", id: q.data!.deal_id } });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const enableShare = useMutation({
    mutationFn: () => api<{ url: string; quote: QuoteFull }>(`/w/${wid}/quotes/${qid}/share`, { method: "POST" }),
    onSuccess: (res) => {
      qc.setQueryData(key, res.quote);
      setShareUrl(res.url);
      copy(res.url, "Public quote link copied");
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const disableShare = useMutation({
    mutationFn: () => api<QuoteFull>(`/w/${wid}/quotes/${qid}/share`, { method: "DELETE" }),
    onSuccess: (data) => {
      qc.setQueryData(key, data);
      setShareUrl(null);
      toast({ message: "Share link disabled", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  if (q.isLoading || (q.data && !draft)) return <QuoteSkeleton />;
  if (q.error && !q.data) {
    // "Not found" only when the server says so; anything else is a failure you can retry.
    return q.error instanceof ApiError && q.error.status === 404 ? (
      <div className="p-6">
        <EmptyState title="Quote not found">It may have been deleted, or the link is wrong.</EmptyState>
      </div>
    ) : (
      <QueryError className="m-6" error={q.error} retry={() => q.refetch()} title="Couldn't load this quote" />
    );
  }
  if (!q.data || !draft || !totals) return <QuoteSkeleton />;
  const quote = q.data;
  const m = (minor: number) => money(minor, quote.currency);
  const pdfUnsaved = dirty ? "Save your changes first" : undefined;

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4 md:p-8">
      <header className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-xs text-muted">
            Quote for{" "}
            <Link to="/w/$wid/$type/$id" params={{ wid, type: "deals", id: quote.deal_id }} className="text-accent hover:underline">
              {quote.deal_name}
            </Link>
          </p>
          <h1 className="flex flex-wrap items-center gap-2 text-xl font-semibold">
            Q-{quote.number}
            {(quote.revision_number ?? 1) > 1 && <Badge tone="neutral">v{quote.revision_number}</Badge>}
            <Badge tone={STATUS_TONE[quote.status]}>{STATUS_LABEL[quote.status]}</Badge>
          </h1>
          {quote.sent_at && (
            <p className="text-xs text-muted">
              Sent {date(quote.sent_at)}
              {quote.sent_to && ` to ${quote.sent_to}`}
              {quote.expiry_nudged_at && ` · Expiry reminder sent ${date(quote.expiry_nudged_at)}`}
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <a
            href={`/api/w/${wid}/quotes/${qid}/preview`}
            target="_blank"
            rel="noopener"
            className="inline-flex h-9 items-center rounded-md border border-border bg-surface px-3.5 text-sm font-medium hover:bg-surface-2"
            aria-disabled={!!pdfUnsaved}
            title={pdfUnsaved ?? "Opens a printable page"}
            onClick={(e) => pdfUnsaved && e.preventDefault()}
          >
            Preview
          </a>
          <Button onClick={() => download.mutate()} loading={download.isPending} disabled={!!pdfUnsaved} title={pdfUnsaved}>
            Download PDF
          </Button>
          {canSend && quote.status !== "accepted" && quote.status !== "declined" && (
            <Button variant="primary" onClick={() => setSending(true)} disabled={dirty || quote.lines.length === 0} title={dirty ? "Save your changes first" : undefined}>
              {quote.status === "sent" ? "Send again" : "Send to customer"}
            </Button>
          )}
        </div>
      </header>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_280px]">
        <Card title="Items">
          {draft.lines.length === 0 && <p className="mb-3 text-sm text-muted">No items yet. Add one from your price book or as a custom line.</p>}
          <ul className="space-y-3">
            {draft.lines.map((l, i) => (
              <li key={l.key} className="rounded-md border border-border p-3">
                {editable ? (
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-[1fr_80px_110px_80px]">
                    <Input className="col-span-2 sm:col-span-1" aria-label={`Item ${i + 1} name`} value={l.name} onChange={(e) => updateLine(i, { name: e.target.value })} placeholder="Item name" />
                    <Input aria-label={`Item ${i + 1} quantity`} inputMode="decimal" type="number" min="0" step="any" placeholder="Qty" value={l.qty} onChange={(e) => updateLine(i, { qty: e.target.value })} />
                    <MoneyInput aria-label={`Item ${i + 1} unit price`} currency={quote.currency} value={l.price} onValueChange={(price) => updateLine(i, { price })} />
                    <Input className="col-span-2 sm:col-span-1" aria-label={`Item ${i + 1} discount %`} inputMode="decimal" type="number" min="0" max="100" step="any" placeholder="Discount %" value={l.discount} onChange={(e) => updateLine(i, { discount: e.target.value })} />
                    <Textarea
                      aria-label={`Item ${i + 1} description`}
                      className="col-span-2 min-h-10 sm:col-span-4"
                      rows={1}
                      placeholder="Description (optional)"
                      value={l.description}
                      onChange={(e) => updateLine(i, { description: e.target.value })}
                    />
                  </div>
                ) : (
                  <div>
                    <p className="font-medium">{l.name}</p>
                    {l.description && <p className="whitespace-pre-line text-sm text-muted">{l.description}</p>}
                    <p className="text-sm text-muted">
                      {formatQty(toMilli(l.qty))} × {m(toMinor(l.price))}
                      {toBp(l.discount) > 0 && ` − ${formatPct(toBp(l.discount))}`}
                    </p>
                  </div>
                )}
                <div className="mt-2 flex items-center gap-1 text-sm">
                  {editable && (
                    <>
                      <Button size="sm" variant="ghost" aria-label={`Move item ${i + 1} up`} disabled={i === 0} onClick={() => update({ lines: swap(draft.lines, i, i - 1) })}>
                        ↑
                      </Button>
                      <Button size="sm" variant="ghost" aria-label={`Move item ${i + 1} down`} disabled={i === draft.lines.length - 1} onClick={() => update({ lines: swap(draft.lines, i, i + 1) })}>
                        ↓
                      </Button>
                      <Button size="sm" variant="ghost" className="text-danger" onClick={() => update({ lines: draft.lines.filter((_, j) => j !== i) })}>
                        Remove
                      </Button>
                    </>
                  )}
                  <span className="ml-auto font-medium tabular-nums">{m(totals.lines[i] ?? 0)}</span>
                </div>
              </li>
            ))}
          </ul>
          {editable && products.error && (
            <QueryError className="mt-3" error={products.error} retry={() => products.refetch()} title="Couldn't load your price book" />
          )}
          {editable && (
            <AddLine
              products={(products.data ?? []).filter((p) => p.currency === quote.currency)}
              otherCurrency={(products.data ?? []).some((p) => p.currency !== quote.currency)}
              currency={quote.currency}
              onAdd={(line) => update({ lines: [...draft.lines, { key: crypto.randomUUID(), ...line }] })}
            />
          )}
        </Card>

        <div className="min-w-0 space-y-4">
          <Card title="Total">
            <dl className="space-y-1 text-sm">
              <Row label="Subtotal" value={m(totals.subtotal)} />
              {editable ? (
                <>
                  <PctRow label="Discount" value={draft.discount} onChange={(v) => update({ discount: v })} amount={totals.discount ? `−${m(totals.discount)}` : ""} />
                  <PctRow label={draft.tax_label || "Tax"} value={draft.tax} onChange={(v) => update({ tax: v })} amount={m(totals.tax)} />
                </>
              ) : (
                <>
                  {totals.discount > 0 && <Row label={`Discount (${formatPct(toBp(draft.discount))})`} value={`−${m(totals.discount)}`} />}
                  {totals.tax > 0 && <Row label={`${draft.tax_label || "Tax"} (${formatPct(toBp(draft.tax))})`} value={m(totals.tax)} />}
                </>
              )}
              <div className="flex justify-between border-t border-border pt-2 text-base font-semibold">
                <dt>Total</dt>
                <dd className="tabular-nums">{m(totals.total)}</dd>
              </div>
            </dl>
          </Card>
          <Card title="Prepared for">
            <p className="text-sm">
              {quote.bill_to.company_name && <strong className="block">{quote.bill_to.company_name}</strong>}
              {quote.bill_to.person_name ?? <span className="text-muted">No contact on the deal</span>}
              {quote.bill_to.person_email && <span className="block text-muted">{quote.bill_to.person_email}</span>}
            </p>
            {quote.status === "draft" && <p className="mt-2 text-xs text-muted">Taken from the deal's company and contact when you save or send.</p>}
          </Card>
          <Card title="Online acceptance">
            {quote.accepted_by_name && (
              <div className="mb-3 rounded-md border border-border bg-surface p-2.5 text-xs">
                <div className="font-medium text-fg">
                  {quote.status === "accepted" ? "Accepted" : "Declined"} online by {quote.accepted_by_name}
                </div>
                {quote.accepted_by_email && <div className="text-muted">{quote.accepted_by_email}</div>}
                {quote.decided_at && <div className="text-muted">{date(quote.decided_at)}</div>}
                {quote.accepted_note && <p className="mt-1 italic text-muted">&ldquo;{quote.accepted_note}&rdquo;</p>}
                {quote.status === "accepted" && quote.signature_data && (
                  <div className="mt-2 border-t border-border/60 pt-2">
                    {quote.signature_type === "drawn" && quote.signature_data.startsWith("data:image/png;base64,") ? (
                      <img src={quote.signature_data} alt={`Signature of ${quote.accepted_by_name}`} className="h-12 max-w-full rounded border border-border bg-white p-1" />
                    ) : (
                      <div className="font-serif text-base italic text-fg">{quote.signature_data}</div>
                    )}
                    {quote.signature_hash && (
                      <div className="mt-1 font-mono text-[10px] text-muted" title={quote.signature_hash}>
                        Verified SHA-256: {quote.signature_hash.slice(0, 14)}…
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
            <p className="mb-2.5 text-xs text-muted">
              Share a live link so your buyer can view, sign, and accept or decline this quote online.
            </p>
            {shareUrl && (
              <div className="mb-2.5 space-y-1.5">
                <Input readOnly value={shareUrl} aria-label="Public quote link" className="h-8 text-xs" onFocus={(e) => e.target.select()} />
                <div className="flex gap-1.5">
                  <Button size="sm" onClick={() => copy(shareUrl, "Link copied")}>
                    Copy link
                  </Button>
                  <a
                    href={shareUrl}
                    target="_blank"
                    rel="noopener"
                    className="inline-flex h-8 items-center rounded-md border border-border bg-surface px-2.5 text-xs font-medium hover:bg-surface-2"
                  >
                    Open ↗
                  </a>
                </div>
              </div>
            )}
            {canEdit && (
              <div className="flex flex-wrap gap-1.5">
                <Button size="sm" loading={enableShare.isPending} disabled={dirty} onClick={() => enableShare.mutate()}>
                  {quote.share_enabled ? "New share link" : "Create share link"}
                </Button>
                {Boolean(quote.share_enabled) && (
                  <Button size="sm" variant="ghost" className="text-danger" loading={disableShare.isPending} onClick={() => disableShare.mutate()}>
                    Disable
                  </Button>
                )}
              </div>
            )}
          </Card>
          {revisions.error && !revisions.data && (
            <QueryError error={revisions.error} retry={() => revisions.refetch()} title="Couldn't load revisions" />
          )}
          {(revisions.data?.length ?? 0) > 1 && (
            <Card title="Revisions">
              <ul className="divide-y divide-border text-xs">
                {revisions.data!.map((rev) => (
                  <li key={rev.id} className="flex items-center justify-between gap-2 py-1.5">
                    <Link
                      to="/w/$wid/quotes/$qid"
                      params={{ wid, qid: rev.id }}
                      className={rev.id === quote.id ? "font-semibold text-accent" : "hover:underline"}
                    >
                      v{rev.revision_number} · Q-{rev.number}
                    </Link>
                    <span className="flex items-center gap-1.5">
                      <span className="font-mono text-muted">{money(rev.total_minor, rev.currency, true)}</span>
                      <Badge tone={STATUS_TONE[rev.status]}>{STATUS_LABEL[rev.status]}</Badge>
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      </div>

      <Card title="Details">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Title">{(p) => <Input {...p} disabled={!editable} value={draft.title} onChange={(e) => update({ title: e.target.value })} />}</Field>
          <Field label="Valid until">{(p) => <Input {...p} type="date" disabled={!editable} value={draft.valid_until} onChange={(e) => update({ valid_until: e.target.value })} />}</Field>
          <Field label="Tax label">{(p) => <Input {...p} disabled={!editable} value={draft.tax_label} onChange={(e) => update({ tax_label: e.target.value })} placeholder="Tax" />}</Field>
          <div className="sm:col-span-3">
            <Field label="Notes" hint="Shown above the terms">
              {(p) => <Textarea {...p} disabled={!editable} value={draft.notes} onChange={(e) => update({ notes: e.target.value })} />}
            </Field>
          </div>
          <div className="sm:col-span-3">
            <Field label="Terms">{(p) => <Textarea {...p} disabled={!editable} value={draft.terms} onChange={(e) => update({ terms: e.target.value })} />}</Field>
          </div>
        </div>
      </Card>

      {canEdit && (
        <div className="sticky bottom-0 -mx-4 flex flex-wrap items-center gap-2 border-t border-border bg-bg px-4 py-3 md:-mx-8 md:px-8">
          {editable ? (
            <>
              <Button variant="primary" onClick={() => save.mutate()} loading={save.isPending} disabled={!dirty}>
                Save quote
              </Button>
              {dirty && (
                <>
                  <span className="text-sm text-muted">Unsaved changes</span>
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setDirty(false);
                      setDraft(toDraft(quote));
                    }}
                  >
                    Discard
                  </Button>
                </>
              )}
            </>
          ) : (
            <span className="text-sm text-muted">{quote.status === "draft" ? "" : "Sent quotes are locked so they match what the customer received."}</span>
          )}
          <span className="ml-auto flex flex-wrap gap-2">
            {(quote.status === "sent" || quote.status === "draft") && (
              <>
                <Button onClick={() => status.mutate("accepted")} disabled={dirty} loading={status.isPending && status.variables === "accepted"}>
                  Mark accepted
                </Button>
                <Button variant="ghost" onClick={() => status.mutate("declined")} disabled={dirty}>
                  Mark declined
                </Button>
              </>
            )}
            <Button variant="ghost" onClick={() => revise.mutate()} loading={revise.isPending} disabled={dirty}>
              New revision
            </Button>
            <Button variant="ghost" onClick={() => duplicate.mutate()} loading={duplicate.isPending} disabled={dirty}>
              Duplicate
            </Button>
            {canDelete && quote.status === "draft" && (
              <Button
                variant="ghost"
                className="text-danger"
                loading={remove.isPending}
                onClick={async () =>
                  (await confirm({ title: `Delete draft Q-${quote.number}?`, body: "The draft and its lines are deleted. This can't be undone.", action: "Delete draft", danger: true })) &&
                  remove.mutate()
                }
              >
                Delete draft
              </Button>
            )}
          </span>
        </div>
      )}

      {sending && <SendDialog wid={wid} quote={quote} onClose={() => setSending(false)} onSent={(d) => qc.setQueryData(key, d)} />}
    </div>
  );
}

/** Header, items and totals columns, and the details card: the loaded page's layout. */
function QuoteSkeleton() {
  return (
    <div aria-busy data-skeleton className="mx-auto max-w-5xl space-y-4 p-4 md:p-8">
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex-1 space-y-2">
          <Skeleton className="h-3 w-32" />
          <Skeleton className="h-6 w-28" />
        </div>
        <Skeleton className="h-9 w-24" />
        <Skeleton className="h-9 w-32" />
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_280px]">
        <SkeletonCard lines={4} />
        <div className="space-y-4">
          <SkeletonCard lines={3} />
          <SkeletonCard lines={2} />
        </div>
      </div>
      <SkeletonCard lines={3} />
    </div>
  );
}

function swap<T>(arr: T[], a: number, b: number): T[] {
  const out = [...arr];
  [out[a], out[b]] = [out[b], out[a]];
  return out;
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-2">
      <dt className="text-muted">{label}</dt>
      <dd className="tabular-nums">{value}</dd>
    </div>
  );
}

function PctRow({ label, value, onChange, amount }: { label: string; value: string; onChange: (v: string) => void; amount: string }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <dt className="flex items-center gap-1.5 text-muted">
        {label}
        <Input aria-label={`${label} %`} className="h-7 w-16 px-1.5 text-xs" type="number" min="0" max="100" step="any" placeholder="0" value={value} onChange={(e) => onChange(e.target.value)} />%
      </dt>
      <dd className="tabular-nums">{amount}</dd>
    </div>
  );
}

function AddLine({
  products,
  otherCurrency,
  currency,
  onAdd,
}: {
  products: Product[];
  otherCurrency: boolean;
  currency: string;
  onAdd: (l: { product_id: string | null; name: string; description: string; qty: string; price: string; discount: string }) => void;
}) {
  const [pick, setPick] = useState("");
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      {products.length > 0 && (
        <Select
          aria-label="Add from price book"
          className="w-full sm:w-64"
          value={pick}
          onChange={(e) => {
            const p = products.find((x) => x.id === e.target.value);
            if (p) onAdd({ product_id: p.id, name: p.name, description: p.description ?? "", qty: "1", price: fromMinor(p.unit_price_minor), discount: "" });
            setPick("");
          }}
        >
          <option value="">Add from price book…</option>
          {products.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} · {money(p.unit_price_minor, p.currency)}
            </option>
          ))}
        </Select>
      )}
      <Button size="sm" onClick={() => onAdd({ product_id: null, name: "", description: "", qty: "1", price: "0.00", discount: "" })}>
        + Custom line
      </Button>
      {otherCurrency && <span className="text-xs text-muted">Only {currency} products are listed (this quote is in {currency}).</span>}
    </div>
  );
}

function SendDialog({ wid, quote, onClose, onSent }: { wid: string; quote: QuoteFull; onClose: () => void; onSent: (q: QuoteFull) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const first = quote.bill_to.person_name?.split(" ")[0] ?? "";
  const [subject, setSubject] = useState(`Quote Q-${quote.number}${quote.title ? `: ${quote.title}` : ""}`);
  const [message, setMessage] = useState(`Hi${first ? ` ${first}` : ""},\n\nPlease find our quote attached. Let me know if you have any questions.\n\n`);
  const send = useMutation({
    mutationFn: () => api<QuoteFull>(`/w/${wid}/quotes/${quote.id}/send`, { body: { subject, message } }),
    onSuccess: (d) => {
      onSent(d);
      invalidateRecords(qc, wid);
      toast({ message: `Sent to ${d.sent_to}`, tone: "info" });
      onClose();
    },
  });
  return (
    <Dialog open onClose={onClose} title={`Send Q-${quote.number}`}>
      <form
        className="space-y-3"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          send.mutate();
        }}
      >
        <p className="text-sm">
          To: {quote.bill_to.person_email ? <strong>{quote.bill_to.person_email}</strong> : <span className="text-danger">The deal has no contact with an email address.</span>}
        </p>
        <Field label="Subject">{(p) => <Input {...p} value={subject} onChange={(e) => setSubject(e.target.value)} />}</Field>
        <Field label="Message" hint="The quote is attached as a PDF. Replies go to your own inbox.">
          {(p) => <Textarea {...p} className="min-h-40" value={message} onChange={(e) => setMessage(e.target.value)} />}
        </Field>
        {send.error && <p role="alert" className="text-sm text-danger">{send.error.message}</p>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={send.isPending} disabled={!quote.bill_to.person_email || !subject.trim() || !message.trim()}>
            Send
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
