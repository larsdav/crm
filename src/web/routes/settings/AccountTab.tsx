import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useWorkspace } from "../../components/Shell";
import { Badge, Button, Card, Field, FieldAction, Input, QueryError, Select, SkeletonList, Textarea, TypeToConfirm, useConfirm, useToast } from "../../components/ui";
import { getTheme, setTheme, type Theme } from "../../lib/theme";
import { api, needsReauth, type NotifyPrefs, reauthenticate, type SessionInfo } from "../../lib/api";
import { relative } from "../../lib/format";
import { useMe } from "../../lib/hooks";
import { clearOfflineData } from "../../lib/offline";
import { CalendarFeedCard } from "../ExtrasSettings";
import { BookingLinksCard } from "../WorkspaceSettingsCards";

export function AccountTab() {
  const { canEdit } = useWorkspace();
  return (
    <>
      <Account />
      <Appearance />
      <ActiveSessionsCard />
      {canEdit && <BookingLinksCard />}
      <CalendarFeedCard />
      <Passkeys />
    </>
  );
}

/** Theme and keyboard shortcuts: personal, kept on this device. */
function Appearance() {
  const [theme, set] = useState<Theme>(getTheme);
  return (
    <Card title="Appearance">
      <div className="flex flex-wrap items-end gap-4">
        <Field label="Theme" hint="Saved on this device">
          {(p) => (
            <Select
              {...p}
              className="w-40"
              value={theme}
              onChange={(e) => {
                const t = e.target.value as Theme;
                set(t);
                setTheme(t);
              }}
            >
              <option value="system">Match system</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </Select>
          )}
        </Field>
        <p className="pb-2 text-sm text-muted">
          Press <kbd className="rounded border border-border bg-surface px-1.5 text-xs">?</kbd> anywhere to see keyboard shortcuts.
        </p>
      </div>
    </Card>
  );
}

function Account() {
  const me = useMe();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const current = me.data?.user.name ?? "";
  const [name, setName] = useState(current);
  // If the profile arrives (or changes) after first render, show it unless the user is mid-edit.
  const [seen, setSeen] = useState(current);
  useEffect(() => {
    if (current !== seen) {
      if (name === seen) setName(current);
      setSeen(current);
    }
  }, [current, seen, name]);

  const currentSig = me.data?.user.email_signature ?? "";
  const [signature, setSignature] = useState(currentSig);
  const [seenSig, setSeenSig] = useState(currentSig);
  useEffect(() => {
    if (currentSig !== seenSig) {
      if (signature === seenSig) setSignature(currentSig);
      setSeenSig(currentSig);
    }
  }, [currentSig, seenSig, signature]);

  const save = useMutation({
    mutationFn: () => api("/me", { method: "PATCH", body: { name: name.trim() } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["me"] });
      // Member lists (in every workspace) show this name.
      qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === "w" && q.queryKey[2] === "members" });
      toast({ message: "Saved", tone: "info" });
    },
  });
  const saveSignature = useMutation({
    mutationFn: () => api("/me/preferences", { method: "PATCH", body: { email_signature: signature.trim() || null } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["me"] });
      toast({ message: "Email signature saved", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const digest = useMutation({
    mutationFn: (on: boolean) => api("/me/preferences", { method: "PATCH", body: { digest: on } }),
    onSuccess: (_d, on) => {
      qc.invalidateQueries({ queryKey: ["me"] });
      toast({ message: on ? "Daily summary on" : "Daily summary off", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const notifyPrefs = me.data?.user.notify_prefs ?? { mention_email: true, task_email: true, quote_email: true };
  const saveNotifyPref = useMutation({
    mutationFn: (patch: Partial<NotifyPrefs>) => api("/me/preferences", { method: "PATCH", body: { notify_prefs: patch } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["me"] });
      toast({ message: "Notification preferences updated", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const [deleting, setDeleting] = useState(false);
  const delAccount = useMutation({
    mutationFn: () => api("/me", { method: "DELETE", body: { confirm_email: me.data?.user.email } }),
    onSuccess: async () => {
      qc.clear();
      await clearOfflineData();
      navigate({ to: "/login", search: { next: undefined, error: undefined } });
    },
    onError: async (e) => {
      if (!needsReauth(e)) return;
      toast({ message: "For your security, sign in again, then delete your account.", tone: "info" });
      await clearOfflineData();
      await reauthenticate(window.location.pathname);
    },
  });
  const logoutAll = useMutation({
    mutationFn: () => api("/auth/logout-all", { method: "POST" }),
    onSuccess: async () => {
      qc.clear();
      await clearOfflineData();
      navigate({ to: "/login", search: { next: undefined, error: undefined } });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  return (
    <Card title="Your account">
      <form className="flex items-start gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim() && !save.isPending) save.mutate(); }}>
        <div className="min-w-0 flex-1">
          <Field label="Display name" error={save.error?.message} hint={me.data?.user.email}>
            {(p) => <Input {...p} autoComplete="name" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
        </div>
        <FieldAction>
          <Button type="submit" loading={save.isPending} disabled={!name.trim() || name.trim() === current}>Save</Button>
        </FieldAction>
      </form>

      <form
        className="mt-4 space-y-2 border-t border-border pt-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!saveSignature.isPending && signature.trim() !== currentSig.trim()) saveSignature.mutate();
        }}
      >
        <Field
          label="Email signature"
          hint="Automatically added to the bottom of emails you compose from Clearline."
          error={saveSignature.error?.message}
        >
          {(p) => (
            <Textarea
              {...p}
              className="min-h-24"
              maxLength={1000}
              value={signature}
              onChange={(e) => setSignature(e.target.value)}
              placeholder={"Best,\nAlex Rivera\nAccount Executive · Acme"}
            />
          )}
        </Field>
        <div className="flex justify-end">
          <Button type="submit" size="sm" loading={saveSignature.isPending} disabled={signature.trim() === currentSig.trim()}>
            Save signature
          </Button>
        </div>
      </form>

      <div className="mt-4 space-y-3 border-t border-border pt-4">
        <p className="text-xs font-semibold uppercase tracking-wide text-muted">Email notifications</p>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={!!me.data?.user.digest}
            onChange={(e) => digest.mutate(e.target.checked)}
            disabled={digest.isPending}
          />
          <span>
            Email me a daily summary at 7am
            {me.data?.user.timezone && <span className="text-muted"> ({me.data.user.timezone.replace(/_/g, " ")})</span>}
            <span className="block text-xs text-muted">Overdue and due tasks, deals closing soon and deals gone quiet. Only sent when there's something to do.</span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={notifyPrefs.mention_email}
            onChange={(e) => saveNotifyPref.mutate({ mention_email: e.target.checked })}
            disabled={saveNotifyPref.isPending}
          />
          <span>
            Email me when someone @mentions me
            <span className="block text-xs text-muted">In-app bell notifications always stay on.</span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={notifyPrefs.task_email}
            onChange={(e) => saveNotifyPref.mutate({ task_email: e.target.checked })}
            disabled={saveNotifyPref.isPending}
          />
          <span>
            Email me when a teammate assigns me a task
            <span className="block text-xs text-muted">Sent when someone else creates or reassigns a task to you.</span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={notifyPrefs.quote_email}
            onChange={(e) => saveNotifyPref.mutate({ quote_email: e.target.checked })}
            disabled={saveNotifyPref.isPending}
          />
          <span>
            Email me when a customer accepts or declines a quote
            <span className="block text-xs text-muted">Instant alert for quotes you created or deals you own.</span>
          </span>
        </label>
      </div>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button variant="ghost" onClick={() => logoutAll.mutate()} loading={logoutAll.isPending}>
          Sign out of all devices
        </Button>
        <Button variant="ghost" className="text-danger" onClick={() => setDeleting(true)}>
          Delete my account…
        </Button>
      </div>
      <div className="mt-4 border-t border-border pt-3 text-xs text-muted">
        <span className="mr-2 font-medium text-fg">Legal &amp; compliance:</span>
        <span className="inline-flex flex-wrap gap-x-3 gap-y-1">
          <Link to="/legal/$doc" params={{ doc: "privacy" }} className="hover:text-fg hover:underline">Privacy</Link>
          <Link to="/legal/$doc" params={{ doc: "terms" }} className="hover:text-fg hover:underline">Terms</Link>
          <Link to="/legal/$doc" params={{ doc: "security" }} className="hover:text-fg hover:underline">Security</Link>
          <Link to="/legal/$doc" params={{ doc: "cookies" }} className="hover:text-fg hover:underline">Cookies</Link>
          <Link to="/legal/$doc" params={{ doc: "dpa" }} className="hover:text-fg hover:underline">DPA</Link>
          <Link to="/legal/$doc" params={{ doc: "subprocessors" }} className="hover:text-fg hover:underline">Sub-processors</Link>
        </span>
      </div>
      <TypeToConfirm
        open={deleting}
        onClose={() => setDeleting(false)}
        title="Delete your account"
        description={
          <>Removes your account and sign-in methods. Workspaces only you belong to are deleted. If you own a workspace with other members, make someone else the owner first.</>
        }
        phrase={me.data?.user.email ?? ""}
        action="Delete account"
        pending={delAccount.isPending}
        error={delAccount.error?.message}
        onConfirm={() => delAccount.mutate()}
      />
    </Card>
  );
}

function ActiveSessionsCard() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  const sessions = useQuery({
    queryKey: ["me", "sessions"],
    queryFn: () => api<{ items: SessionInfo[] }>("/me/sessions").then((r) => r.items),
  });
  const revoke = useMutation({
    mutationFn: (session: SessionInfo) => api<{ ok: true; revoked_current: boolean }>(`/me/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" }),
    onSuccess: async (res) => {
      if (res.revoked_current) {
        qc.clear();
        await clearOfflineData();
        navigate({ to: "/login", search: { next: undefined, error: undefined } });
        return;
      }
      qc.invalidateQueries({ queryKey: ["me", "sessions"] });
      toast({ message: "Session revoked", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  return (
    <Card title="Active sessions">
      <p className="mb-3 text-sm text-muted">
        Devices currently signed in to your account. Revoke any session you don't recognise to sign it out immediately.
      </p>
      {sessions.isLoading && <SkeletonList rows={2} />}
      {sessions.error && <QueryError error={sessions.error} retry={() => sessions.refetch()} title="Couldn't load active sessions" />}
      {!sessions.isLoading && !sessions.error && (sessions.data?.length ?? 0) === 0 && (
        <p className="text-sm text-muted">No active sessions.</p>
      )}
      {(sessions.data?.length ?? 0) > 0 && (
        <ul className="divide-y divide-border rounded-md border border-border">
          {sessions.data!.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{s.device}</span>
                  {s.current && <Badge tone="accent">Current device</Badge>}
                </div>
                <p className="mt-0.5 text-xs text-muted">
                  Last active {relative(s.last_seen_at)} · Signed in {relative(s.created_at)}
                </p>
              </div>
              <Button
                size="sm"
                variant="ghost"
                className="text-danger"
                loading={revoke.isPending && revoke.variables?.id === s.id}
                onClick={async () => {
                  const ok = await confirm({
                    title: s.current ? "Sign out of this device?" : `Revoke ${s.device}?`,
                    body: s.current
                      ? "You'll be signed out on this browser and returned to the login screen."
                      : "That device will be signed out immediately and will need to sign in again.",
                    action: s.current ? "Sign out" : "Revoke session",
                    danger: true,
                  });
                  if (ok) revoke.mutate(s);
                }}
              >
                {s.current ? "Sign out" : "Revoke"}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function Passkeys() {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const list = useQuery({
    queryKey: ["passkeys"],
    queryFn: () => api<{ items: { id: string; name: string; created_at: number; last_used_at: number | null }[] }>("/auth/passkeys"),
  });
  const add = useMutation({
    mutationFn: async () => {
      const { challenge_id, options } = await api<{ challenge_id: string; options: never }>("/auth/passkeys/register/options", { method: "POST" });
      // Loaded on demand: most visits to Settings never add a passkey.
      const { startRegistration } = await import("@simplewebauthn/browser");
      const response = await startRegistration({ optionsJSON: options });
      const name = /Mac|iPhone|iPad/.test(navigator.userAgent) ? "Apple device" : /Android/.test(navigator.userAgent) ? "Android" : /Windows/.test(navigator.userAgent) ? "Windows" : "Passkey";
      return api("/auth/passkeys/register/verify", { body: { challenge_id, response, name } });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["passkeys"] });
      toast({ message: "Passkey added. You can now sign in with it.", tone: "info" });
    },
    onError: async (e) => {
      if (/NotAllowedError|AbortError/.test(`${e.name} ${e.message}`)) return;
      if (needsReauth(e)) {
        toast({ message: "For your security, sign in again, then add the passkey.", tone: "info" });
        await reauthenticate(window.location.pathname);
        return;
      }
      toast({ message: e.message, tone: "error" });
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/auth/passkeys/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["passkeys"] }),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  return (
    <Card title="Passkeys">
      <p className="mb-3 text-sm text-muted">Sign in with your fingerprint, face or device PIN: faster than email links and phishing-resistant.</p>
      {list.isLoading && <SkeletonList rows={1} className="mb-3" />}
      {list.error && <QueryError className="mb-3" error={list.error} retry={() => list.refetch()} title="Couldn't load your passkeys" />}
      <ul className="mb-3 divide-y divide-border">
        {list.data?.items.map((p) => (
          <li key={p.id} className="flex items-center gap-3 py-2 text-sm">
            <span className="flex-1">
              🔑 {p.name}
              <span className="ml-2 text-xs text-muted">{p.last_used_at ? `last used ${new Date(p.last_used_at).toLocaleDateString()}` : "never used"}</span>
            </span>
            <Button
              size="sm"
              variant="ghost"
              className="text-danger"
              loading={remove.isPending && remove.variables === p.id}
              onClick={async () =>
                (await confirm({
                  title: `Remove "${p.name}"?`,
                  body: "You won't be able to sign in with this passkey any more.",
                  action: "Remove passkey",
                  danger: true,
                })) && remove.mutate(p.id)
              }
            >
              Remove
            </Button>
          </li>
        ))}
      </ul>
      <Button onClick={() => add.mutate()} loading={add.isPending}>
        Add a passkey
      </Button>
    </Card>
  );
}
