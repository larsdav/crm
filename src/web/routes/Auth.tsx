import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useNavigate, useSearch } from "@tanstack/react-router";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { LegalLinks } from "../components/LegalFooter";
import { Button, Field, Input } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { useMe } from "../lib/hooks";
import { rememberNext, takeNext } from "../lib/nav";
import { clearOfflineData } from "../lib/offline";
import { INVITE_KEY, LoadingOrOffline } from "./Home";

/** Fixed text for the error codes the OAuth callback redirects with. The raw query value is never rendered. */
const SSO_ERRORS: Record<string, string> = {
  cancelled: "Sign-in was cancelled. Try again when you're ready.",
  expired: "That sign-in attempt expired. Please try again.",
  failed: "We couldn't complete sign-in with that provider. Please try again.",
  unverified: "That account's email address isn't verified with the provider. Verify it there, or use an email link instead.",
  email_unverified: "That account's email address isn't verified with the provider. Verify it there, or use an email link instead.",
  no_email: "The provider didn't share an email address, so we can't sign you in that way. Use an email link instead.",
  not_enabled: "That sign-in method isn't enabled here.",
  sso_required: "Your organization requires single sign-on. Enter your work email and choose \"Sign in with SSO\".",
  sso_not_set_up: "Single sign-on isn't set up for that email's company. Use an email link instead.",
  rate_limited: "Too many sign-in attempts. Wait a minute and try again.",
  sso_failed: "Your company's sign-in service didn't confirm who you are. Try again, or ask your IT admin.",
  sso_wrong_domain: "Your company's sign-in service sent an email address from a different domain. Ask your IT admin to check the setup.",
};
const SSO_ERROR_FALLBACK = "Sign-in didn't work. Please try again.";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** A network failure has no useful message of its own ("Failed to fetch"); say what to do instead. */
const errorText = (e: unknown) => (e instanceof ApiError ? e.message : "Couldn't reach the server. Check your connection and try again.");

function AuthLayout({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="flex min-h-full flex-col items-center justify-center bg-surface px-4 py-8">
      <div className="w-full max-w-sm rounded-[var(--radius-card)] border border-border bg-bg p-6 shadow-sm">
        <Link to="/" search={{ landing: "1" }} className="mb-4 inline-flex items-center gap-2 text-sm font-semibold tracking-tight hover:opacity-85">
          <img src="/favicon.svg" alt="" className="size-8 rounded-md" />
          <span>Clearline</span>
        </Link>
        <h1 className="mb-4 text-lg font-semibold">{title}</h1>
        {children}
      </div>
      <footer className="mt-6 max-w-md text-center text-xs text-muted">
        <LegalLinks compact className="justify-center" />
      </footer>
    </main>
  );
}

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, opts: { sitekey: string; callback: (t: string) => void; "expired-callback"?: () => void }) => string;
      reset: (id?: string) => void;
    };
  }
}

const TURNSTILE_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

/** `resetKey` changes after a failed submit: tokens are single-use, so the widget issues a fresh one. */
function Turnstile({ siteKey, onToken, resetKey }: { siteKey: string; onToken: (t: string | null) => void; resetKey: number }) {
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
    // Load the script once, however many times this effect runs.
    let script = document.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SRC}"]`);
    if (!script) {
      script = document.createElement("script");
      script.src = TURNSTILE_SRC;
      script.async = true;
      document.head.appendChild(script);
    }
    const el = script;
    el.addEventListener("load", render);
    return () => {
      cancelled = true;
      el.removeEventListener("load", render);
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

export function LoginPage() {
  const { next, error: ssoError } = useSearch({ from: "/login" });
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [email, setEmail] = useState("");
  const [ssoHint, setSsoHint] = useState(false);
  const [code, setCode] = useState("");
  const [codeInvalid, setCodeInvalid] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [sentEmail, setSentEmail] = useState<string | null>(null);
  const [devAuth, setDevAuth] = useState<{ dev_link?: string; dev_code?: string } | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const [resentNote, setResentNote] = useState(false);
  const [needResendTurnstile, setNeedResendTurnstile] = useState(false);
  const config = useQuery({
    queryKey: ["config"],
    queryFn: () => api<{ turnstile_site_key: string; passkeys: boolean; sso: { id: string; name: string }[] }>("/config"),
    staleTime: Infinity,
  });
  const send = useMutation({
    mutationFn: (overrideToken?: string | null) =>
      api<{ dev_link?: string; dev_code?: string }>("/auth/magic-link", {
        body: { email: email.trim(), turnstile_token: (overrideToken ?? token) || undefined },
      }),
    onSuccess: (data) => {
      const wasResend = sentEmail !== null;
      setSentEmail(email.trim());
      setDevAuth(data);
      setCooldown(30);
      setResentNote(wasResend);
      setNeedResendTurnstile(false);
      setToken(null);
      setAttempt((n) => n + 1);
      if (wasResend) {
        setCode("");
        setCodeInvalid(null);
        verifyCode.reset();
      }
    },
    onError: () => {
      setToken(null);
      setAttempt((n) => n + 1);
    },
  });
  useEffect(() => {
    if (cooldown <= 0) return;
    const t = window.setTimeout(() => setCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => window.clearTimeout(t);
  }, [cooldown]);
  const verifyCode = useMutation({
    mutationFn: (digits: string) => api("/auth/verify-code", { body: { email: (sentEmail ?? email).trim(), code: digits } }),
    onSuccess: async () => {
      qc.clear();
      await clearOfflineData();
      await qc.invalidateQueries({ queryKey: ["me"] });
      navigate({ to: takeNext() });
    },
  });
  useEffect(() => rememberNext(next), [next]);

  const passkey = useMutation({
    mutationFn: async () => {
      const { challenge_id, options } = await api<{ challenge_id: string; options: never }>("/auth/passkeys/login/options", { method: "POST" });
      const { startAuthentication } = await import("@simplewebauthn/browser");
      const response = await startAuthentication({ optionsJSON: options });
      return api("/auth/passkeys/login/verify", { body: { challenge_id, response } });
    },
    onSuccess: async () => {
      qc.clear();
      await clearOfflineData();
      await qc.invalidateQueries({ queryKey: ["me"] });
      navigate({ to: takeNext() });
    },
  });
  const passkeyError =
    passkey.error && !(passkey.error instanceof Error && /NotAllowedError|AbortError|cancel/i.test(`${passkey.error.name} ${passkey.error.message}`))
      ? errorText(passkey.error)
      : null;
  const ssoMessage = ssoError ? (SSO_ERRORS[ssoError] ?? SSO_ERROR_FALLBACK) : null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (send.isPending) return;
    if (!EMAIL_RE.test(email.trim())) return setInvalid("Enter your email address, like you@company.com.");
    setInvalid(null);
    setCode("");
    setCodeInvalid(null);
    verifyCode.reset();
    send.mutate(undefined);
  };

  const handleResend = () => {
    if (send.isPending || cooldown > 0) return;
    if (config.data?.turnstile_site_key && !token) {
      setNeedResendTurnstile(true);
      return;
    }
    send.mutate(token);
  };

  const codeDigits = code.replace(/\D+/g, "");
  const submitCode = (e: FormEvent) => {
    e.preventDefault();
    if (verifyCode.isPending) return;
    if (codeDigits.length !== 6) return setCodeInvalid("Enter the 6-digit code from your email.");
    setCodeInvalid(null);
    verifyCode.mutate(codeDigits);
  };

  const formatCodeInput = (raw: string) => {
    const digits = raw.replace(/\D+/g, "").slice(0, 6);
    return digits.length > 3 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : digits;
  };

  if (sentEmail) {
    const devCode = devAuth?.dev_code;
    return (
      <AuthLayout title="Check your email">
        <p className="text-sm text-muted">
          We sent a sign-in link and 6-digit code to <strong className="break-all text-fg">{sentEmail}</strong>. Open the link on any device, or enter the code below to sign in here. Both expire in 15 minutes.
        </p>
        {resentNote && (
          <p role="status" className="mt-2 rounded-md border border-border bg-surface px-3 py-2 text-xs text-fg">
            Fresh sign-in link and 6-digit code sent.
          </p>
        )}
        <form onSubmit={submitCode} className="mt-4 space-y-3" noValidate>
          <Field label="6-digit sign-in code" error={codeInvalid ?? (verifyCode.error ? errorText(verifyCode.error) : undefined)}>
            {(p) => (
              <Input
                {...p}
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                autoCapitalize="none"
                spellCheck={false}
                autoFocus
                maxLength={12}
                placeholder="123 456"
                className="text-center font-mono text-lg tracking-[0.2em]"
                value={code}
                onChange={(e) => {
                  setCode(formatCodeInput(e.target.value));
                  if (codeInvalid) setCodeInvalid(null);
                  if (verifyCode.error) verifyCode.reset();
                }}
              />
            )}
          </Field>
          <Button type="submit" variant="primary" className="w-full" loading={verifyCode.isPending} disabled={codeDigits.length !== 6}>
            Sign in with code
          </Button>
        </form>
        {(devAuth?.dev_link || devCode) && (
          <div className="mt-4 space-y-1.5 rounded-md border border-border bg-surface p-3 text-xs">
            {devAuth?.dev_link && (
              <a className="block text-accent underline" href={devAuth.dev_link}>
                Development: open sign-in link
              </a>
            )}
            {devCode && (
              <div className="flex items-center justify-between gap-2 text-muted">
                <span>
                  Development code: <strong className="font-mono text-fg">{formatCodeInput(devCode)}</strong>
                </span>
                <button
                  type="button"
                  className="text-accent underline"
                  onClick={() => {
                    setCode(formatCodeInput(devCode));
                    setCodeInvalid(null);
                  }}
                >
                  Fill
                </button>
              </div>
            )}
          </div>
        )}
        {needResendTurnstile && config.data?.turnstile_site_key && (
          <div className="mt-3 space-y-2">
            <p className="text-xs text-muted">Complete the quick check below to send a fresh email:</p>
            <Turnstile
              siteKey={config.data.turnstile_site_key}
              onToken={(t) => {
                setToken(t);
                if (t && !send.isPending) send.mutate(t);
              }}
              resetKey={attempt}
            />
          </div>
        )}
        {send.error && (
          <p role="alert" className="mt-3 text-xs text-danger">
            {errorText(send.error)}
          </p>
        )}
        <div className="mt-4 flex flex-col gap-2">
          <Button
            className="w-full"
            loading={send.isPending}
            disabled={cooldown > 0}
            onClick={handleResend}
          >
            {cooldown > 0 ? `Resend link & code (${cooldown}s)` : "Resend link & code"}
          </Button>
          <Button
            className="w-full"
            variant="ghost"
            onClick={() => {
              setSentEmail(null);
              setDevAuth(null);
              setResentNote(false);
              setNeedResendTurnstile(false);
              setCooldown(0);
              setCode("");
              setCodeInvalid(null);
              verifyCode.reset();
              send.reset();
            }}
          >
            Use a different email
          </Button>
        </div>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout title="Sign in">
      <form onSubmit={submit} className="space-y-4" noValidate>
        <Field label="Work email" error={invalid ?? (send.error ? errorText(send.error) : undefined)}>
          {(p) => (
            <Input
              {...p}
              type="email"
              inputMode="email"
              autoComplete="email"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus
              required
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (invalid) setInvalid(null);
              }}
              placeholder="you@company.com"
            />
          )}
        </Field>
        {config.data?.turnstile_site_key && <Turnstile siteKey={config.data.turnstile_site_key} onToken={setToken} resetKey={attempt} />}
        <Button type="submit" variant="primary" className="w-full" loading={send.isPending} disabled={!email}>
          Email me a sign-in link
        </Button>
        <p className="text-xs text-muted">No password needed — we&apos;ll send a link and a 6-digit code so you can sign in on any device. New here? It creates your account too.</p>
      </form>
      <div className="my-4 flex items-center gap-3 text-xs text-muted">
        <span className="h-px flex-1 bg-border" />
        or
        <span className="h-px flex-1 bg-border" />
      </div>
      <div className="space-y-2">
        {config.data?.passkeys && (
          <Button className="w-full" onClick={() => passkey.mutate()} loading={passkey.isPending}>
            🔑 Sign in with a passkey
          </Button>
        )}
        <Button
          className="w-full"
          onClick={() => {
            const e = email.trim();
            if (!EMAIL_RE.test(e)) {
              setSsoHint(true);
              return;
            }
            window.location.assign(`/api/auth/sso/start?email=${encodeURIComponent(e)}${next ? `&next=${encodeURIComponent(next)}` : ""}`);
          }}
        >
          Sign in with SSO
        </Button>
        {ssoHint && !EMAIL_RE.test(email.trim()) && <p className="text-xs text-muted">Enter your work email above, then choose Sign in with SSO.</p>}
        {config.data?.sso.map((p) => (
          <a
            key={p.id}
            href={`/api/auth/oauth/${p.id}/start${next ? `?next=${encodeURIComponent(next)}` : ""}`}
            className="flex h-9 w-full items-center justify-center rounded-md border border-border bg-surface text-sm font-medium hover:bg-surface-2"
          >
            Continue with {p.name}
          </a>
        ))}
        {config.error && (
          <p role="alert" className="text-sm text-danger">
            Couldn't load the other sign-in options. You can still use an email link.
          </p>
        )}
        {(passkeyError || ssoMessage) && (
          <p role="alert" className="text-sm text-danger">
            {passkeyError ?? ssoMessage}
          </p>
        )}
      </div>
    </AuthLayout>
  );
}

function hashToken() {
  return new URLSearchParams(location.hash.slice(1)).get("token") ?? "";
}

export function VerifyPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [token] = useState(hashToken);
  const verify = useMutation({
    mutationFn: () => api("/auth/verify", { body: { token } }),
    onSuccess: async () => {
      history.replaceState(null, "", location.pathname); // drop the token from the URL
      qc.clear();
      await clearOfflineData();
      await qc.invalidateQueries({ queryKey: ["me"] });
      navigate({ to: takeNext() });
    },
  });
  return (
    <AuthLayout title="Sign in to Clearline">
      {verify.error ? (
        <>
          <p className="text-sm text-danger" role="alert">
            {errorText(verify.error)}
          </p>
          <Button className="mt-4" onClick={() => navigate({ to: "/login", search: { next: undefined, error: undefined } })}>
            Back to sign in
          </Button>
        </>
      ) : (
        <>
          {!token && (
            <p className="mb-3 text-sm text-danger" role="alert">
              This sign-in link is incomplete. Open the link from your email again, or request a new one.
            </p>
          )}
          <Button variant="primary" className="w-full" autoFocus loading={verify.isPending} disabled={!token} onClick={() => verify.mutate()}>
            Continue
          </Button>
          {token && (
            <p className="mt-3 text-xs text-muted">
              Trying to sign in on a different device? Leave this page closed and enter the 6-digit code from the email on that device instead.
            </p>
          )}
          {!token && (
            <Button className="mt-2 w-full" variant="ghost" onClick={() => navigate({ to: "/login", search: { next: undefined, error: undefined } })}>
              Back to sign in
            </Button>
          )}
        </>
      )}
    </AuthLayout>
  );
}

export function InvitePage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const me = useMe();
  const [token] = useState(() => hashToken() || sessionStorage.getItem(INVITE_KEY) || "");
  const accept = useMutation({
    mutationFn: () => api<{ workspace_id: string }>("/invites/accept", { body: { token } }),
    onSuccess: async (r) => {
      sessionStorage.removeItem(INVITE_KEY);
      await qc.invalidateQueries({ queryKey: ["me"] });
      navigate({ to: "/w/$wid", params: { wid: r.workspace_id } });
    },
  });
  const signedOut = !!me.error;
  // Keep the invite across the sign-in round trip (an effect, not a write during render).
  useEffect(() => {
    if (signedOut && token) sessionStorage.setItem(INVITE_KEY, token);
  }, [signedOut, token]);
  if (me.isPending) return <LoadingOrOffline />;
  if (me.error) {
    return (
      <AuthLayout title="You've been invited">
        <p className="mb-4 text-sm text-muted">Sign in with the email address the invite was sent to.</p>
        <Button variant="primary" className="w-full" onClick={() => navigate({ to: "/login", search: { next: "/invite", error: undefined } })}>
          Sign in to accept
        </Button>
      </AuthLayout>
    );
  }
  return (
    <AuthLayout title="Join workspace">
      <p className="mb-4 text-sm text-muted">Signed in as {me.data?.user.email}.</p>
      {accept.error && (
        <p className="mb-3 text-sm text-danger" role="alert">
          {errorText(accept.error)}
        </p>
      )}
      {!token && (
        <p className="mb-3 text-sm text-danger" role="alert">
          This invite link is incomplete. Open the link from your invitation email again.
        </p>
      )}
      <Button variant="primary" className="w-full" loading={accept.isPending} disabled={!token} onClick={() => accept.mutate()}>
        Accept invite
      </Button>
    </AuthLayout>
  );
}

export function OnboardingPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const me = useMe();
  const [name, setName] = useState("");
  const [withSample, setWithSample] = useState(true);
  const create = useMutation({
    mutationFn: async () => {
      const ws = await api<{ id: string }>("/workspaces", { body: { name: name.trim() } });
      if (withSample) {
        await api(`/w/${ws.id}/sample-data`, { method: "POST" }).catch(() => {});
      }
      return ws;
    },
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: ["me"] });
      navigate({ to: "/w/$wid", params: { wid: r.id } });
    },
  });
  if (me.error) return <Navigate to="/login" search={{ next: undefined, error: undefined }} />;
  return (
    <AuthLayout title="Create your workspace">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim() && !create.isPending) create.mutate();
        }}
        className="space-y-4"
      >
        <Field label="Company or team name" error={create.error ? errorText(create.error) : undefined}>
          {(p) => <Input {...p} autoFocus required maxLength={80} autoComplete="organization" value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme Inc." />}
        </Field>
        <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-surface p-3 text-xs">
          <input type="checkbox" className="mt-0.5 accent-accent" checked={withSample} onChange={(e) => setWithSample(e.target.checked)} />
          <span>
            <strong className="block text-fg">Start with sample companies, deals, quotes &amp; tasks</strong>
            <span className="text-muted">Explore Clearline right away — clear all sample records in 1 click whenever you&apos;re ready.</span>
          </span>
        </label>
        <Button type="submit" variant="primary" className="w-full" loading={create.isPending} disabled={!name.trim()}>
          Create workspace
        </Button>
      </form>
    </AuthLayout>
  );
}
