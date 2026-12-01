import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { type FormEvent, useEffect, useRef, useState } from "react";
import type { LeadFormField } from "../../shared/extras";
import { Button, Field, Input, Select, Spinner, Textarea } from "../components/ui";
import { api, ApiError } from "../lib/api";

interface PublicFormData {
  workspace_name: string;
  turnstile_site_key: string;
  form: {
    id: string;
    name: string;
    heading: string;
    description: string;
    submit_label: string;
    success_message: string;
    fields: LeadFormField[];
  };
}

const TURNSTILE_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

function TurnstileBox({ siteKey, onToken, resetKey }: { siteKey: string; onToken: (t: string | null) => void; resetKey: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const render = () => {
      if (cancelled || !ref.current || !window.turnstile) return;
      ref.current.replaceChildren();
      widget.current = window.turnstile.render(ref.current, { sitekey: siteKey, callback: onToken, "expired-callback": () => onToken(null) });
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
  useEffect(() => {
    if (resetKey > 0 && widget.current && window.turnstile) {
      onToken(null);
      window.turnstile.reset(widget.current);
    }
  }, [resetKey, onToken]);
  return <div ref={ref} className="min-h-[65px]" />;
}

export function PublicFormPage() {
  const { wid, token } = useParams({ from: "/f/$wid/$token" });
  const [values, setValues] = useState<Record<string, string>>({});
  const [hp, setHp] = useState("");
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const q = useQuery({
    queryKey: ["public-form", wid, token],
    queryFn: () => api<PublicFormData>(`/public/forms/${wid}/${token}`),
    retry: false,
  });

  const submit = useMutation({
    mutationFn: () =>
      api<{ ok: boolean; message: string }>(`/public/forms/${wid}/${token}/submit`, {
        body: { values, _hp: hp || undefined, turnstile_token: turnstileToken ?? undefined },
      }),
    onError: () => setAttempt((n) => n + 1),
  });

  if (q.isPending) {
    return (
      <main className="flex min-h-full items-center justify-center bg-surface p-6">
        <Spinner />
      </main>
    );
  }

  if (q.error || !q.data) {
    return (
      <main className="flex min-h-full items-center justify-center bg-surface p-6">
        <div className="max-w-md rounded-xl border border-border bg-bg p-6 text-center shadow-sm">
          <h1 className="text-lg font-semibold">Form unavailable</h1>
          <p className="mt-2 text-sm text-muted">
            {q.error instanceof ApiError ? q.error.message : "This form is no longer accepting responses."}
          </p>
        </div>
      </main>
    );
  }

  const { workspace_name, form, turnstile_site_key } = q.data;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!submit.isPending) submit.mutate();
  };

  return (
    <main className="flex min-h-full items-center justify-center bg-surface px-4 py-8">
      <div className="w-full max-w-md rounded-xl border border-border bg-bg p-6 shadow-sm">
        <div className="text-xs font-medium text-muted">{workspace_name}</div>
        <h1 className="mt-1 text-xl font-semibold tracking-tight">{form.heading}</h1>
        {form.description && <p className="mt-1.5 text-sm text-muted">{form.description}</p>}

        {submit.isSuccess ? (
          <div className="mt-6 rounded-lg border border-success/40 bg-success/10 p-4 text-sm">
            <div className="font-medium text-fg">{submit.data.message}</div>
          </div>
        ) : (
          <form onSubmit={onSubmit} className="mt-5 space-y-4">
            {/* Hidden honeypot for spam bots */}
            <div className="sr-only" aria-hidden="true">
              <label>
                Leave this empty
                <input tabIndex={-1} autoComplete="off" value={hp} onChange={(e) => setHp(e.target.value)} />
              </label>
            </div>

            {form.fields.map((f) => {
              const val = values[f.key] ?? "";
              const setVal = (v: string) => setValues((prev) => ({ ...prev, [f.key]: v }));
              return (
                <Field key={f.key} label={`${f.label}${f.required ? " *" : ""}`}>
                  {(p) =>
                    f.type === "textarea" ? (
                      <Textarea {...p} rows={3} required={f.required} value={val} onChange={(e) => setVal(e.target.value)} />
                    ) : f.type === "select" ? (
                      <Select {...p} required={f.required} value={val} onChange={(e) => setVal(e.target.value)}>
                        <option value="">Choose…</option>
                        {(f.options ?? []).map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </Select>
                    ) : (
                      <Input
                        {...p}
                        type={f.type === "email" ? "email" : f.type === "phone" ? "tel" : "text"}
                        required={f.required}
                        value={val}
                        onChange={(e) => setVal(e.target.value)}
                      />
                    )
                  }
                </Field>
              );
            })}

            {turnstile_site_key && <TurnstileBox siteKey={turnstile_site_key} onToken={setTurnstileToken} resetKey={attempt} />}

            {submit.error && (
              <p role="alert" className="text-sm text-danger">
                {submit.error instanceof ApiError ? submit.error.message : "Could not submit form. Please try again."}
              </p>
            )}

            <Button type="submit" variant="primary" className="w-full" loading={submit.isPending}>
              {form.submit_label || "Submit"}
            </Button>
          </form>
        )}
        <p className="mt-5 flex items-center justify-center gap-3 text-[11px] text-muted">
          <span>Powered by Clearline</span>
          <span aria-hidden>·</span>
          <Link to="/legal/$doc" params={{ doc: "privacy" }} className="hover:text-fg hover:underline">
            Privacy
          </Link>
          <Link to="/legal/$doc" params={{ doc: "terms" }} className="hover:text-fg hover:underline">
            Terms
          </Link>
        </p>
      </div>
    </main>
  );
}
