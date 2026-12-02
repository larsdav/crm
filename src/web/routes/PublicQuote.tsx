import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { PoweredByLegalFooter } from "../components/LegalFooter";
import { Button, Dialog, Field, Input, Spinner, Textarea } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { money } from "../lib/format";

interface PublicQuoteData {
  workspace_name: string;
  turnstile_site_key?: string;
  quote: {
    id: string;
    number: number;
    title: string;
    status: "draft" | "sent" | "accepted" | "declined";
    currency: string;
    valid_until: string | null;
    discount_bp: number;
    tax_bp: number;
    tax_label: string;
    subtotal_minor: number;
    discount_minor: number;
    tax_minor: number;
    total_minor: number;
    notes: string | null;
    terms: string | null;
    decided_at: number | null;
    accepted_by_name: string | null;
    /** Why it can no longer be accepted (expired, replaced by a newer version), or null. */
    unavailable?: string | null;
    accepted_note: string | null;
    signature_type?: "typed" | "drawn" | null;
    signature_data?: string | null;
    signature_hash?: string | null;
    revision_number?: number;
    deal_name: string;
    bill_to: { company_name?: string | null; person_name?: string | null; person_title?: string | null };
    seller: { name?: string; address?: string; email?: string; tax_id?: string };
    lines: {
      id: string;
      name: string;
      description: string | null;
      quantity_milli: number;
      unit_price_minor: number;
      discount_bp: number;
      total_minor: number;
    }[];
  };
}

export function PublicQuotePage() {
  const { wid, token } = useParams({ from: "/q/$wid/$token" });
  const qc = useQueryClient();
  const [modal, setModal] = useState<"accept" | "decline" | null>(null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [note, setNote] = useState("");
  const [sigMode, setSigMode] = useState<"typed" | "drawn">("drawn");
  const [sigData, setSigData] = useState<string | null>(null);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const q = useQuery({
    queryKey: ["public-quote", wid, token],
    queryFn: () => api<PublicQuoteData>(`/public/quotes/${wid}/${token}`),
    retry: false,
  });

  const decide = useMutation({
    mutationFn: (action: "accept" | "decline") =>
      api<PublicQuoteData>(`/public/quotes/${wid}/${token}/${action}`, {
        body: {
          name: name.trim(),
          email: email.trim() || undefined,
          note: note.trim() || undefined,
          ...(action === "accept"
            ? {
                signature_type: sigMode,
                signature_data: sigMode === "drawn" ? sigData || undefined : name.trim(),
              }
            : {}),
          turnstile_token: turnstileToken || undefined,
        },
      }),
    onSuccess: (data) => {
      qc.setQueryData(["public-quote", wid, token], data);
      setModal(null);
    },
    onError: () => {
      setTurnstileToken(null);
      setAttempt((a) => a + 1);
    },
  });

  if (q.isPending) {
    return (
      <main className="flex min-h-full items-center justify-center bg-surface p-6">
        <span data-loading-delayed>
          <Spinner />
        </span>
      </main>
    );
  }

  if (q.error || !q.data) {
    return (
      <main className="flex min-h-full items-center justify-center bg-surface p-6">
        <div className="max-w-md rounded-xl border border-border bg-bg p-6 text-center shadow-sm">
          <h1 className="text-lg font-semibold">Quote unavailable</h1>
          <p className="mt-2 text-sm text-muted">
            {q.error instanceof ApiError ? q.error.message : "This quote link may have expired or been disabled."}
          </p>
        </div>
      </main>
    );
  }

  const { workspace_name, quote } = q.data;
  const sellerName = quote.seller?.name || workspace_name;
  const canDecide = (quote.status === "draft" || quote.status === "sent") && !quote.unavailable;

  return (
    <main className="min-h-full bg-surface px-4 py-8 sm:py-12">
      <div className="mx-auto max-w-3xl">
        {/* Top bar */}
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 print:hidden">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <span>{sellerName}</span>
            <span className="text-muted">·</span>
            <span className="font-mono text-muted">Q-{quote.number}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => window.print()}>Print / PDF</Button>
            {canDecide && (
              <>
                <Button onClick={() => setModal("decline")}>Decline</Button>
                <Button variant="primary" onClick={() => setModal("accept")}>
                  Accept quote
                </Button>
              </>
            )}
          </div>
        </div>

        {quote.unavailable && (quote.status === "draft" || quote.status === "sent") && (
          <div role="status" className="mb-4 rounded-[var(--radius-card)] border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm print:hidden">
            {quote.unavailable}
          </div>
        )}

        {/* Decision confirmation banner */}
        {(quote.status === "accepted" || quote.status === "declined") && (
          <div
            className={`mb-4 rounded-xl border p-4 text-sm ${
              quote.status === "accepted"
                ? "border-success/40 bg-success/10 text-fg"
                : "border-danger/40 bg-danger/10 text-fg"
            }`}
          >
            <div className="font-semibold">
              Quote {quote.status === "accepted" ? "accepted" : "declined"}
              {quote.accepted_by_name ? ` by ${quote.accepted_by_name}` : ""}
              {quote.decided_at ? ` on ${new Date(quote.decided_at).toLocaleDateString()}` : ""}
            </div>
            {quote.accepted_note && <p className="mt-1 text-xs text-muted">Note: &ldquo;{quote.accepted_note}&rdquo;</p>}
            {quote.status === "accepted" && (quote.signature_data || quote.signature_hash) && (
              <div className="mt-3 flex flex-wrap items-end justify-between gap-3 border-t border-border/50 pt-3">
                <div>
                  <div className="text-[11px] uppercase tracking-wider text-muted">Electronic signature</div>
                  {quote.signature_type === "drawn" && quote.signature_data?.startsWith("data:image/png;base64,") ? (
                    <img src={quote.signature_data} alt={`Signature of ${quote.accepted_by_name ?? "signer"}`} className="mt-1 h-14 max-w-[260px] rounded border border-border bg-white p-1" />
                  ) : (
                    <div className="mt-1 font-serif text-xl italic tracking-wide text-fg">{quote.signature_data || quote.accepted_by_name}</div>
                  )}
                </div>
                {quote.signature_hash && (
                  <div className="font-mono text-[11px] text-muted" title={quote.signature_hash}>
                    SHA-256: {quote.signature_hash.slice(0, 16)}…
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Quote document */}
        <article className="rounded-xl border border-border bg-bg p-6 shadow-sm sm:p-8">
          <div className="flex flex-wrap items-start justify-between gap-6 border-b border-border pb-6">
            <div>
              <div className="text-xs font-semibold uppercase tracking-wider text-accent">Quote Q-{quote.number}</div>
              <h1 className="mt-1 text-2xl font-semibold tracking-tight">{quote.title || quote.deal_name}</h1>
              {quote.valid_until && <p className="mt-1 text-xs text-muted">Valid until {quote.valid_until}</p>}
            </div>
            <div className="text-right text-sm">
              <div className="font-semibold">{sellerName}</div>
              {quote.seller?.address && <div className="mt-0.5 whitespace-pre-line text-xs text-muted">{quote.seller.address}</div>}
              {quote.seller?.email && <div className="mt-0.5 text-xs text-muted">{quote.seller.email}</div>}
              {quote.seller?.tax_id && <div className="mt-0.5 text-xs text-muted">Tax ID: {quote.seller.tax_id}</div>}
            </div>
          </div>

          {(quote.bill_to?.company_name || quote.bill_to?.person_name) && (
            <div className="mt-5 text-sm">
              <div className="text-xs font-semibold uppercase tracking-wider text-muted">Prepared for</div>
              {quote.bill_to.company_name && <div className="mt-1 font-medium">{quote.bill_to.company_name}</div>}
              {quote.bill_to.person_name && (
                <div className="text-muted">
                  {quote.bill_to.person_name}
                  {quote.bill_to.person_title ? ` · ${quote.bill_to.person_title}` : ""}
                </div>
              )}
            </div>
          )}

          {/* Line items */}
          <div className="mt-6 overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs uppercase tracking-wider text-muted">
                  <th className="py-2 pr-3">Item</th>
                  <th className="py-2 px-3 text-right">Qty</th>
                  <th className="py-2 px-3 text-right">Unit price</th>
                  <th className="py-2 pl-3 text-right">Total</th>
                </tr>
              </thead>
              <tbody>
                {quote.lines.map((line) => (
                  <tr key={line.id} className="border-b border-border/60">
                    <td className="py-3 pr-3">
                      <div className="font-medium">{line.name}</div>
                      {line.description && <div className="mt-0.5 text-xs text-muted">{line.description}</div>}
                      {line.discount_bp > 0 && <div className="mt-0.5 text-xs text-accent">Discount: {(line.discount_bp / 100).toFixed(2)}%</div>}
                    </td>
                    <td className="py-3 px-3 text-right font-mono">{(line.quantity_milli / 1000).toLocaleString()}</td>
                    <td className="py-3 px-3 text-right font-mono">{money(line.unit_price_minor, quote.currency)}</td>
                    <td className="py-3 pl-3 text-right font-mono font-medium">{money(line.total_minor, quote.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Totals */}
          <div className="mt-6 flex justify-end">
            <dl className="w-full max-w-xs space-y-1.5 text-sm">
              <div className="flex justify-between text-muted">
                <dt>Subtotal</dt>
                <dd className="font-mono">{money(quote.subtotal_minor, quote.currency)}</dd>
              </div>
              {quote.discount_minor > 0 && (
                <div className="flex justify-between text-muted">
                  <dt>Discount ({(quote.discount_bp / 100).toFixed(2)}%)</dt>
                  <dd className="font-mono">-{money(quote.discount_minor, quote.currency)}</dd>
                </div>
              )}
              {quote.tax_minor > 0 && (
                <div className="flex justify-between text-muted">
                  <dt>
                    {quote.tax_label || "Tax"} ({(quote.tax_bp / 100).toFixed(2)}%)
                  </dt>
                  <dd className="font-mono">{money(quote.tax_minor, quote.currency)}</dd>
                </div>
              )}
              <div className="flex justify-between border-t border-border pt-2 text-base font-semibold">
                <dt>Total</dt>
                <dd className="font-mono">{money(quote.total_minor, quote.currency)}</dd>
              </div>
            </dl>
          </div>

          {(quote.notes || quote.terms) && (
            <div className="mt-8 grid gap-4 border-t border-border pt-5 text-xs text-muted sm:grid-cols-2">
              {quote.notes && (
                <div>
                  <div className="mb-1 font-semibold uppercase tracking-wider text-fg">Notes</div>
                  <p className="whitespace-pre-line leading-relaxed">{quote.notes}</p>
                </div>
              )}
              {quote.terms && (
                <div>
                  <div className="mb-1 font-semibold uppercase tracking-wider text-fg">Terms</div>
                  <p className="whitespace-pre-line leading-relaxed">{quote.terms}</p>
                </div>
              )}
            </div>
          )}
        </article>

        <PoweredByLegalFooter className="mt-6 print:hidden" />
      </div>

      <Dialog open={modal !== null} onClose={() => setModal(null)} title={modal === "accept" ? `Accept Quote Q-${quote.number}` : `Decline Quote Q-${quote.number}`}>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (modal && name.trim() && !decide.isPending) decide.mutate(modal);
          }}
        >
          <p className="text-sm text-muted">
            {modal === "accept"
              ? `Confirm acceptance of ${money(quote.total_minor, quote.currency)} on behalf of ${quote.bill_to?.company_name || "your organization"}.`
              : "Let the sender know why you're declining or what needs to change."}
          </p>
          <Field label="Your full name">
            {(p) => <Input {...p} autoFocus required value={name} onChange={(e) => setName(e.target.value)} placeholder="Alex Rivera" />}
          </Field>
          <Field label="Email (optional)">
            {(p) => <Input {...p} type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="alex@company.com" />}
          </Field>
          <Field label={modal === "accept" ? "PO number or note (optional)" : "Reason or note (optional)"}>
            {(p) => <Textarea {...p} rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder={modal === "accept" ? "PO-2026-041" : ""} />}
          </Field>
          {modal === "accept" && (
            <div className="space-y-2 rounded-lg border border-border bg-surface p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold uppercase tracking-wider text-muted">Electronic signature</span>
                <div className="flex gap-1">
                  <Button type="button" size="sm" variant={sigMode === "drawn" ? "primary" : "ghost"} onClick={() => setSigMode("drawn")}>
                    Draw
                  </Button>
                  <Button type="button" size="sm" variant={sigMode === "typed" ? "primary" : "ghost"} onClick={() => setSigMode("typed")}>
                    Type
                  </Button>
                </div>
              </div>
              {sigMode === "drawn" ? (
                <SignaturePad onChange={setSigData} />
              ) : (
                <div className="flex h-20 items-center justify-center rounded border border-dashed border-border bg-bg px-3 font-serif text-2xl italic text-fg">
                  {name.trim() || "Your signature"}
                </div>
              )}
              <p className="text-[11px] text-muted">
                Signing records your name, timestamp, and a tamper-evident SHA-256 verification fingerprint.
              </p>
            </div>
          )}
          {q.data.turnstile_site_key && (
            <QuoteTurnstile siteKey={q.data.turnstile_site_key} onToken={setTurnstileToken} resetKey={attempt} />
          )}
          {decide.error && (
            <p role="alert" className="text-sm text-danger">
              {decide.error instanceof ApiError ? decide.error.message : "Could not record your response. Please try again."}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setModal(null)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant={modal === "accept" ? "primary" : "danger"}
              loading={decide.isPending}
              disabled={!name.trim() || (modal === "accept" && sigMode === "drawn" && !sigData)}
            >
              {modal === "accept" ? "Sign & accept quote" : "Decline quote"}
            </Button>
          </div>
        </form>
      </Dialog>
    </main>
  );
}

function SignaturePad({ onChange }: { onChange: (dataUrl: string | null) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const hasInkRef = useRef(false);
  const [hasInk, setHasInk] = useState(false);

  const getPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = canvasRef.current!;
    const rect = c.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * c.width,
      y: ((e.clientY - rect.top) / rect.height) * c.height,
    };
  };

  const finishStroke = () => {
    if (!drawing.current) return;
    drawing.current = false;
    const c = canvasRef.current;
    if (c && hasInkRef.current) onChange(c.toDataURL("image/png"));
  };

  const clear = () => {
    const c = canvasRef.current;
    if (!c) return;
    const ctx = c.getContext("2d");
    ctx?.clearRect(0, 0, c.width, c.height);
    hasInkRef.current = false;
    setHasInk(false);
    onChange(null);
  };

  return (
    <div className="space-y-1.5">
      <canvas
        ref={canvasRef}
        width={480}
        height={120}
        onPointerDown={(e) => {
          e.preventDefault();
          const c = canvasRef.current;
          const ctx = c?.getContext("2d");
          if (!c || !ctx) return;
          c.setPointerCapture(e.pointerId);
          drawing.current = true;
          const pt = getPoint(e);
          ctx.lineWidth = 2.5;
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          ctx.strokeStyle = "#111827";
          ctx.beginPath();
          ctx.moveTo(pt.x, pt.y);
          ctx.lineTo(pt.x + 0.1, pt.y + 0.1);
          ctx.stroke();
          if (!hasInkRef.current) {
            hasInkRef.current = true;
            setHasInk(true);
          }
        }}
        onPointerMove={(e) => {
          if (!drawing.current) return;
          e.preventDefault();
          const ctx = canvasRef.current?.getContext("2d");
          if (!ctx) return;
          const pt = getPoint(e);
          ctx.lineTo(pt.x, pt.y);
          ctx.stroke();
          if (!hasInkRef.current) {
            hasInkRef.current = true;
            setHasInk(true);
          }
        }}
        onPointerUp={finishStroke}
        onPointerCancel={finishStroke}
        className="h-28 w-full touch-none select-none rounded border border-border bg-white cursor-crosshair"
        aria-label="Draw your signature"
      />
      <div className="flex items-center justify-between text-[11px] text-muted">
        <span>{hasInk ? "Signature captured" : "Draw your signature above with mouse or finger"}</span>
        {hasInk && (
          <button type="button" onClick={clear} className="text-accent hover:underline">
            Clear
          </button>
        )}
      </div>
    </div>
  );
}

const TURNSTILE_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
function QuoteTurnstile({ siteKey, onToken, resetKey }: { siteKey: string; onToken: (t: string | null) => void; resetKey: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const render = () => {
      if (cancelled || !ref.current || !window.turnstile) return;
      ref.current.replaceChildren();
      widget.current = window.turnstile.render(ref.current, {
        sitekey: siteKey,
        callback: (t) => onToken(t),
        "expired-callback": () => onToken(null),
      });
    };
    if (window.turnstile) render();
    else {
      let s = document.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SRC}"]`);
      if (!s) {
        s = document.createElement("script");
        s.src = TURNSTILE_SRC;
        s.async = true;
        document.head.appendChild(s);
      }
      s.addEventListener("load", render, { once: true });
    }
    return () => {
      cancelled = true;
    };
  }, [siteKey, onToken]);
  useEffect(() => {
    if (resetKey > 0 && widget.current && window.turnstile) window.turnstile.reset(widget.current);
  }, [resetKey]);
  return <div ref={ref} className="min-h-[65px]" />;
}
