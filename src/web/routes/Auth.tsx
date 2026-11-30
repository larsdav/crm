import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Navigate, useNavigate, useSearch } from "@tanstack/react-router";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { startAuthentication } from "@simplewebauthn/browser";
import { Button, Field, Input, Spinner } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { useMe } from "../lib/hooks";

const INVITE_KEY = "pending-invite";

function AuthLayout({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="flex min-h-full items-center justify-center bg-surface px-4">
      <div className="w-full max-w-sm rounded-[var(--radius-card)] border border-border bg-bg p-6 shadow-sm">
        <img src="/favicon.svg" alt="" className="mb-4 size-9" />
        <h1 className="mb-4 text-lg font-semibold">{title}</h1>
        {children}
      </div>
    </main>
  );
}

/** "/" decides where you belong. */
export function Home() {
  const me = useMe();
  if (me.isPending) return <LoadingOrOffline />;
  if (me.error) return <Navigate to="/login" search={{ next: undefined }} />;
  const pending = sessionStorage.getItem(INVITE_KEY);
  if (pending) return <Navigate to="/invite" hash={`token=${pending}`} />;
  const first = me.data?.workspaces[0];
  // A copy saved for offline use can be out of date: confirm with the server before sending someone to onboarding.
  if (!first && me.isFetching) return <FullPageSpinner />;
  if (!first) return <Navigate to="/onboarding" />;
  const last = localStorage.getItem("last-workspace");
  const target = me.data!.workspaces.find((w) => w.id === last) ?? first;
  return <Navigate to="/w/$wid" params={{ wid: target.id }} />;
}

/**
 * "Pending" (no data yet) rather than "loading": while saved offline data is
 * being restored nothing is fetching yet, and that must not look like "no
 * workspaces". Offline with nothing saved, say so instead of spinning forever.
 */
export function LoadingOrOffline() {
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-sm text-muted">
        You're offline, and nothing from this workspace is saved on this device yet. Connect once and recently viewed pages will open offline.
      </div>
    );
  }
  return <FullPageSpinner />;
}

export function FullPageSpinner() {
  return (
    <div className="flex h-full items-center justify-center text-muted">
      <Spinner />
    </div>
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

function Turnstile({ siteKey, onToken }: { siteKey: string; onToken: (t: string | null) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let cancelled = false;
    const render = () => {
      if (cancelled || !ref.current || !window.turnstile) return;
      ref.current.innerHTML = "";
      window.turnstile.render(ref.current, { sitekey: siteKey, callback: onToken, "expired-callback": () => onToken(null) });
    };
    if (window.turnstile) render();
    else {
      const s = document.createElement("script");
      s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      s.async = true;
      s.onload = render;
      document.head.appendChild(s);
    }
    return () => {
      cancelled = true;
    };
  }, [siteKey, onToken]);
  return <div ref={ref} className="min-h-[65px]" />;
}

export function LoginPage() {
  const { next, error: ssoError } = useSearch({ from: "/login" });
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [email, setEmail] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const config = useQuery({
    queryKey: ["config"],
    queryFn: () => api<{ turnstile_site_key: string; passkeys: boolean; sso: { id: string; name: string }[] }>("/config"),
    staleTime: Infinity,
  });
  const send = useMutation({
    mutationFn: () => api<{ dev_link?: string }>("/auth/magic-link", { body: { email, turnstile_token: token ?? undefined } }),
  });
  useEffect(() => {
    if (next) sessionStorage.setItem("after-login", next);
  }, [next]);

  const passkey = useMutation({
    mutationFn: async () => {
      const { challenge_id, options } = await api<{ challenge_id: string; options: never }>("/auth/passkeys/login/options", { method: "POST" });
      const response = await startAuthentication({ optionsJSON: options });
      return api("/auth/passkeys/login/verify", { body: { challenge_id, response } });
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["me"] });
      const dest = sessionStorage.getItem("after-login") ?? "/";
      sessionStorage.removeItem("after-login");
      navigate({ to: dest });
    },
  });
  const passkeyError =
    passkey.error && !(passkey.error instanceof Error && /NotAllowedError|AbortError|cancel/i.test(`${passkey.error.name} ${passkey.error.message}`))
      ? passkey.error.message
      : null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    send.mutate();
  };

  if (send.isSuccess) {
    return (
      <AuthLayout title="Check your email">
        <p className="text-sm text-muted">
          We sent a sign-in link to <strong className="text-fg">{email}</strong>. It expires in 15 minutes.
        </p>
        {send.data?.dev_link && (
          <a className="mt-4 block text-sm text-accent underline" href={send.data.dev_link}>
            Development: open sign-in link
          </a>
        )}
        <Button className="mt-4" variant="ghost" onClick={() => send.reset()}>
          Use a different email
        </Button>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout title="Sign in">
      <form onSubmit={submit} className="space-y-4" noValidate>
        <Field label="Work email" error={send.error instanceof ApiError ? send.error.message : undefined}>
          {(p) => (
            <Input
              {...p}
              type="email"
              autoComplete="email"
              autoFocus
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@company.com"
            />
          )}
        </Field>
        {config.data && <Turnstile siteKey={config.data.turnstile_site_key} onToken={setToken} />}
        <Button type="submit" variant="primary" className="w-full" loading={send.isPending} disabled={!email}>
          Email me a sign-in link
        </Button>
        <p className="text-xs text-muted">No password needed. New here? The same link creates your account.</p>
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
        {config.data?.sso.map((p) => (
          <a
            key={p.id}
            href={`/api/auth/oauth/${p.id}/start${next ? `?next=${encodeURIComponent(next)}` : ""}`}
            className="flex h-9 w-full items-center justify-center rounded-md border border-border bg-surface text-sm font-medium hover:bg-surface-2"
          >
            Continue with {p.name}
          </a>
        ))}
        {(passkeyError || ssoError) && (
          <p role="alert" className="text-sm text-danger">
            {passkeyError ?? ssoError}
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
      await qc.invalidateQueries({ queryKey: ["me"] });
      const next = sessionStorage.getItem("after-login");
      sessionStorage.removeItem("after-login");
      navigate({ to: next ?? "/" });
    },
  });
  return (
    <AuthLayout title="Sign in to CRM">
      {verify.error ? (
        <>
          <p className="text-sm text-danger" role="alert">
            {verify.error.message}
          </p>
          <Button className="mt-4" onClick={() => navigate({ to: "/login", search: { next: undefined } })}>
            Back to sign in
          </Button>
        </>
      ) : (
        <Button variant="primary" className="w-full" autoFocus loading={verify.isPending} disabled={!token} onClick={() => verify.mutate()}>
          Continue
        </Button>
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
  if (me.isPending) return <LoadingOrOffline />;
  if (me.error) {
    sessionStorage.setItem(INVITE_KEY, token);
    return (
      <AuthLayout title="You've been invited">
        <p className="mb-4 text-sm text-muted">Sign in with the email address the invite was sent to.</p>
        <Button variant="primary" className="w-full" onClick={() => navigate({ to: "/login", search: { next: "/invite" } })}>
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
          {accept.error.message}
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
  const create = useMutation({
    mutationFn: () => api<{ id: string }>("/workspaces", { body: { name } }),
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: ["me"] });
      navigate({ to: "/w/$wid", params: { wid: r.id } });
    },
  });
  if (me.error) return <Navigate to="/login" search={{ next: undefined }} />;
  return (
    <AuthLayout title="Create your workspace">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
        className="space-y-4"
      >
        <Field label="Company or team name" error={create.error?.message}>
          {(p) => <Input {...p} autoFocus required value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme Inc." />}
        </Field>
        <Button type="submit" variant="primary" className="w-full" loading={create.isPending} disabled={!name.trim()}>
          Create workspace
        </Button>
      </form>
    </AuthLayout>
  );
}
