import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Card, cx, Field, Input, Spinner, Textarea } from "../components/ui";
import { api } from "../lib/api";

const TURNSTILE_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

function TurnstileBox({ siteKey, onToken }: { siteKey: string; onToken: (t: string | undefined) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let cancelled = false;
    const render = () => {
      if (cancelled || !ref.current || !window.turnstile) return;
      ref.current.replaceChildren();
      window.turnstile.render(ref.current, { sitekey: siteKey, callback: (t: string) => onToken(t), "expired-callback": () => onToken(undefined) });
    };
    if (window.turnstile) {
      render();
      return () => {
        cancelled = true;
      };
    }
    let script = document.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SRC}"]`);
    if (!script) {
      script = document.createElement("script");
      script.src = TURNSTILE_SRC;
      script.async = true;
      document.head.appendChild(script);
    }
    script.addEventListener("load", render);
    return () => {
      cancelled = true;
      script?.removeEventListener("load", render);
    };
  }, [siteKey, onToken]);
  return <div ref={ref} className="min-h-[65px]" />;
}

interface PublicBookingData {
  workspace_name: string;
  host_name: string;
  turnstile_site_key: string;
  link: {
    id: string;
    title: string;
    description: string;
    duration_min: number;
    days_of_week: number[];
    start_hour: number;
    end_hour: number;
    timezone: string;
    location: string;
  };
  busy: { start_at: number; end_at: number }[];
}

interface BookingResult {
  ok: boolean;
  booking: { id: string; guest_name: string; guest_email: string; start_at: number; end_at: number };
  link: { title: string; duration_min: number; location: string };
  ics: string;
}

/** Generate upcoming open slots in the browser's local view using the link's UTC availability window. */
function buildAvailableDays(link: PublicBookingData["link"], busy: PublicBookingData["busy"]) {
  const days: { dateKey: string; label: string; slots: { startAt: number; label: string }[] }[] = [];
  const now = Date.now() + 30 * 60_000; // at least 30 min notice
  const durMs = link.duration_min * 60_000;
  const base = new Date();
  base.setUTCHours(0, 0, 0, 0);

  for (let offset = 0; offset < 14; offset++) {
    const dayStart = new Date(base.getTime() + offset * 86_400_000);
    const dow = dayStart.getUTCDay();
    if (!link.days_of_week.includes(dow)) continue;

    const slots: { startAt: number; label: string }[] = [];
    for (let min = link.start_hour * 60; min + link.duration_min <= link.end_hour * 60; min += link.duration_min) {
      const startAt = dayStart.getTime() + min * 60_000;
      const endAt = startAt + durMs;
      if (startAt < now) continue;
      const overlaps = busy.some((b) => b.start_at < endAt && b.end_at > startAt);
      if (overlaps) continue;
      slots.push({
        startAt,
        label: new Date(startAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }),
      });
    }
    if (slots.length) {
      days.push({
        dateKey: dayStart.toISOString().slice(0, 10),
        label: dayStart.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }),
        slots,
      });
    }
  }
  return days;
}

export function PublicBookingPage() {
  const { wid, token } = useParams({ from: "/book/$wid/$token" });
  const q = useQuery({
    queryKey: ["public-book", wid, token],
    queryFn: () => api<PublicBookingData>(`/public/book/${wid}/${token}`),
    retry: false,
  });

  const days = useMemo(() => (q.data ? buildAvailableDays(q.data.link, q.data.busy) : []), [q.data]);
  const [selectedDay, setSelectedDay] = useState<string>("");
  const [selectedSlot, setSelectedSlot] = useState<number | null>(null);
  const [guestName, setGuestName] = useState("");
  const [guestEmail, setGuestEmail] = useState("");
  const [company, setCompany] = useState("");
  const [notes, setNotes] = useState("");
  const [hp, setHp] = useState("");
  const [turnstileToken, setTurnstileToken] = useState<string | undefined>(undefined);
  const [confirmed, setConfirmed] = useState<BookingResult | null>(null);

  const activeDay = days.find((d) => d.dateKey === selectedDay) ?? days[0];

  const handleTurnstile = useCallback((t: string | undefined) => setTurnstileToken(t), []);

  const submit = useMutation({
    mutationFn: () =>
      api<BookingResult>(`/public/book/${wid}/${token}/submit`, {
        body: {
          name: guestName.trim(),
          email: guestEmail.trim(),
          company: company.trim() || undefined,
          notes: notes.trim() || undefined,
          start_at: selectedSlot,
          turnstile_token: turnstileToken,
          _hp: hp,
        },
      }),
    onSuccess: (res) => setConfirmed(res),
  });

  const downloadIcs = () => {
    if (!confirmed?.ics) return;
    const blob = new Blob([confirmed.ics], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "meeting.ics";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  if (q.isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-surface p-6">
        <Spinner />
      </div>
    );
  }

  if (q.error || !q.data) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-surface p-6">
        <Card className="w-full max-w-md text-center">
          <h1 className="text-lg font-semibold">Booking link unavailable</h1>
          <p className="mt-2 text-sm text-muted">This scheduling link may have been disabled or removed.</p>
        </Card>
      </div>
    );
  }

  const { workspace_name, host_name, link, turnstile_site_key } = q.data;
  const userTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "local time";

  if (confirmed) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-surface p-4 md:p-8">
        <Card className="w-full max-w-md text-center">
          <div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-full bg-emerald-100 text-lg text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300">
            ✓
          </div>
          <h1 className="text-xl font-semibold">You&rsquo;re booked!</h1>
          <p className="mt-2 text-sm text-muted">
            {link.title} with {host_name} ({workspace_name})
          </p>
          <div className="mt-4 rounded-lg border border-border bg-surface p-3 text-left text-sm">
            <div>
              <span className="text-muted">When:</span>{" "}
              <span className="font-medium">{new Date(confirmed.booking.start_at).toLocaleString()}</span>
            </div>
            <div className="mt-1">
              <span className="text-muted">Duration:</span> {link.duration_min} minutes
            </div>
            <div className="mt-1">
              <span className="text-muted">Where:</span> {link.location}
            </div>
          </div>
          <p className="mt-3 text-xs text-muted">A confirmation email has been sent to {confirmed.booking.guest_email}.</p>
          {confirmed.ics && (
            <div className="mt-4">
              <Button variant="primary" onClick={downloadIcs}>
                Download calendar invite (.ics)
              </Button>
            </div>
          )}
        </Card>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-surface p-4 md:p-8">
      <div className="w-full max-w-3xl">
        <div className="mb-4 text-center">
          <p className="text-xs font-medium uppercase tracking-wider text-muted">{workspace_name}</p>
          <h1 className="mt-1 text-2xl font-semibold">{link.title}</h1>
          <p className="mt-1 text-sm text-muted">
            With {host_name} · {link.duration_min} min · {link.location}
          </p>
          {link.description && <p className="mx-auto mt-2 max-w-xl text-sm text-muted">{link.description}</p>}
        </div>

        <Card>
          {!days.length ? (
            <p className="py-6 text-center text-sm text-muted">No open times available in the next two weeks. Please contact {host_name} directly.</p>
          ) : (
            <div className="grid gap-6 md:grid-cols-2">
              <div>
                <h2 className="mb-2 text-sm font-semibold">1. Pick a day &amp; time</h2>
                <p className="mb-3 text-xs text-muted">Times shown in {userTz}</p>
                <div className="flex flex-wrap gap-1.5">
                  {days.map((d) => (
                    <button
                      key={d.dateKey}
                      type="button"
                      onClick={() => {
                        setSelectedDay(d.dateKey);
                        setSelectedSlot(null);
                      }}
                      className={cx(
                        "rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors",
                        activeDay?.dateKey === d.dateKey
                          ? "border-accent bg-accent-soft text-accent"
                          : "border-border bg-bg text-fg hover:bg-surface-2",
                      )}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
                {activeDay && (
                  <div className="mt-4 grid max-h-64 grid-cols-2 gap-1.5 overflow-y-auto pr-1">
                    {activeDay.slots.map((s) => (
                      <button
                        key={s.startAt}
                        type="button"
                        onClick={() => setSelectedSlot(s.startAt)}
                        className={cx(
                          "rounded-md border px-3 py-2 text-xs font-medium transition-colors",
                          selectedSlot === s.startAt
                            ? "border-accent bg-accent text-white"
                            : "border-border bg-bg text-fg hover:border-accent/60 hover:bg-surface",
                        )}
                      >
                        {s.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <form
                className="space-y-3"
                onSubmit={(e: FormEvent) => {
                  e.preventDefault();
                  if (selectedSlot && guestName.trim() && guestEmail.trim() && !submit.isPending) submit.mutate();
                }}
              >
                <h2 className="text-sm font-semibold">2. Your details</h2>
                <input
                  tabIndex={-1}
                  autoComplete="off"
                  aria-hidden
                  className="hidden"
                  value={hp}
                  onChange={(e) => setHp(e.target.value)}
                />
                <Field label="Your name">
                  {(p) => <Input {...p} required maxLength={120} value={guestName} onChange={(e) => setGuestName(e.target.value)} placeholder="Alex Rivera" />}
                </Field>
                <Field label="Work email">
                  {(p) => <Input {...p} type="email" required maxLength={254} value={guestEmail} onChange={(e) => setGuestEmail(e.target.value)} placeholder="alex@company.com" />}
                </Field>
                <Field label="Company (optional)">
                  {(p) => <Input {...p} maxLength={120} value={company} onChange={(e) => setCompany(e.target.value)} placeholder="Acme Corp" />}
                </Field>
                <Field label="Anything we should prepare? (optional)">
                  {(p) => <Textarea {...p} rows={3} maxLength={1000} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Topics, goals, or questions…" />}
                </Field>
                {turnstile_site_key && <TurnstileBox siteKey={turnstile_site_key} onToken={handleTurnstile} />}
                {submit.error && <p className="text-xs text-danger">{submit.error.message}</p>}
                <Button
                  type="submit"
                  variant="primary"
                  className="w-full"
                  loading={submit.isPending}
                  disabled={!selectedSlot || !guestName.trim() || !guestEmail.trim()}
                >
                  {selectedSlot ? `Confirm ${new Date(selectedSlot).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}` : "Select a time slot first"}
                </Button>
              </form>
            </div>
          )}
        </Card>

        <footer className="mt-4 flex items-center justify-center gap-3 text-xs text-muted">
          <span>Powered by Clearline</span>
          <span>·</span>
          <Link to="/privacy" className="hover:underline">
            Privacy
          </Link>
          <span>·</span>
          <Link to="/terms" className="hover:underline">
            Terms
          </Link>
        </footer>
      </div>
    </div>
  );
}
