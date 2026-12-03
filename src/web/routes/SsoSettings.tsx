import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, Field, Input, QueryError, Select, Textarea, useConfirm, useCopy, useToast } from "../components/ui";
import { api, needsReauth, reauthenticate } from "../lib/api";
import { relative } from "../lib/format";

interface SsoConnection {
  id: string;
  domain: string;
  idp_entity_id: string;
  idp_sso_url: string;
  verified: boolean;
  enforce: boolean;
  auto_join_role: "member" | "viewer" | null;
  last_success_at: number | null;
  sp_entity_id: string;
  acs_url: string;
  metadata_url: string;
  dns: { type: string; name: string; value: string };
}

/**
 * SAML single sign-on: (1) enter the IdP's details, (2) give the IdP our entity id and ACS URL,
 * (3) prove the domain with a TXT record, (4) sign in once with SSO, (5) optionally require it.
 */
export function SsoCard() {
  const { wid, role } = useWorkspace();
  // Only the owner changes SSO (whoever controls the IdP can sign in as anyone at the domain).
  const isOwner = role === "owner";
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const copy = useCopy();
  const key = ["w", wid, "sso"];
  const q = useQuery({ queryKey: key, queryFn: () => api<{ connection: SsoConnection | null }>(`/w/${wid}/sso`).then((r) => r.connection) });
  const conn = q.data ?? null;
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ domain: "", idp_entity_id: "", idp_sso_url: "", idp_cert: "", auto_join_role: "" });
  useEffect(() => {
    if (conn) setForm((f) => ({ ...f, domain: conn.domain, idp_entity_id: conn.idp_entity_id, idp_sso_url: conn.idp_sso_url, auto_join_role: conn.auto_join_role ?? "" }));
  }, [conn]);
  const done = (data: { connection: SsoConnection | null }) => {
    qc.setQueryData(key, data.connection);
    void qc.invalidateQueries({ queryKey: ["w", wid, "audit"] });
  };
  const onError = (e: Error) => {
    toast({ message: e.message, tone: "error" });
    if (needsReauth(e)) reauthenticate(window.location.pathname + window.location.search);
  };

  const save = useMutation({
    mutationFn: () => api<{ connection: SsoConnection }>(`/w/${wid}/sso`, { method: "PUT", body: { ...form, auto_join_role: form.auto_join_role || null } }),
    onSuccess: (d) => {
      done(d);
      setEditing(false);
      toast({ message: "Single sign-on saved", tone: "info" });
    },
    onError,
  });
  const verify = useMutation({
    mutationFn: () => api<{ connection: SsoConnection }>(`/w/${wid}/sso/verify`, { method: "POST" }),
    onSuccess: (d) => {
      done(d);
      toast({ message: `${d.connection.domain} verified`, tone: "info" });
    },
    onError,
  });
  const enforce = useMutation({
    mutationFn: (on: boolean) => api<{ connection: SsoConnection; signed_out: number }>(`/w/${wid}/sso`, { method: "PATCH", body: { enforce: on } }),
    onSuccess: (d) => {
      done(d);
      if (d.signed_out) toast({ message: `${d.signed_out} session${d.signed_out === 1 ? "" : "s"} not signed in with SSO ${d.signed_out === 1 ? "was" : "were"} signed out`, tone: "info" });
    },
    onError,
  });
  const remove = useMutation({
    mutationFn: () => api(`/w/${wid}/sso`, { method: "DELETE" }),
    onSuccess: () => done({ connection: null }),
    onError,
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate();
  };
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const copyRow = (label: string, value: string) => (
    <div className="grid grid-cols-[120px_1fr_auto] items-center gap-2 text-sm">
      <span className="text-muted">{label}</span>
      <code className="truncate rounded bg-surface px-1.5 py-0.5 text-xs" title={value}>
        {value}
      </code>
      <Button size="sm" variant="ghost" onClick={() => copy(value, `${label} copied`)}>
        Copy
      </Button>
    </div>
  );

  return (
    <Card title="Single sign-on (SAML)" actions={conn && <Badge tone={conn.enforce ? "success" : conn.verified ? "accent" : "warning"}>{conn.enforce ? "Required" : conn.verified ? "On" : "Domain not verified"}</Badge>}>
      <p className="mb-3 text-sm text-muted">
        Let people at your company sign in through Okta, Microsoft Entra ID, Google Workspace or any SAML 2.0 identity provider.
      </p>
      {q.error ? (
        <QueryError error={q.error} retry={() => q.refetch()} title="Couldn't load single sign-on" />
      ) : q.isLoading ? null : !isOwner && !conn ? (
        <p className="text-sm text-muted">Not set up. Only the workspace owner can set up single sign-on.</p>
      ) : !conn || editing ? (
        <form onSubmit={submit} className="space-y-3">
          <Field label="Email domain" hint="People with addresses at this domain sign in with SSO">
            {(p) => <Input {...p} required placeholder="acme.com" value={form.domain} onChange={set("domain")} />}
          </Field>
          <Field label="IdP sign-in URL" hint="Also called SSO URL or SAML endpoint">
            {(p) => <Input {...p} required type="url" placeholder="https://acme.okta.com/app/…/sso/saml" value={form.idp_sso_url} onChange={set("idp_sso_url")} />}
          </Field>
          <Field label="IdP entity ID" hint="Also called Issuer">
            {(p) => <Input {...p} required placeholder="http://www.okta.com/exk…" value={form.idp_entity_id} onChange={set("idp_entity_id")} />}
          </Field>
          <Field label="IdP signing certificate" hint="X.509, PEM or base64">
            {(p) => <Textarea {...p} required={!conn} rows={4} placeholder="-----BEGIN CERTIFICATE-----" value={form.idp_cert} onChange={set("idp_cert")} />}
          </Field>
          <Field label="New people from this domain">
            {(p) => (
              <Select {...p} className="w-64" value={form.auto_join_role} onChange={set("auto_join_role")}>
                <option value="">Must be invited first</option>
                <option value="member">Join this workspace as members</option>
                <option value="viewer">Join this workspace as viewers</option>
              </Select>
            )}
          </Field>
          <div className="flex gap-2">
            <Button type="submit" variant="primary" loading={save.isPending}>
              Save
            </Button>
            {conn && (
              <Button type="button" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            )}
          </div>
        </form>
      ) : (
        <div className="space-y-4 text-sm">
          <section className="space-y-1.5">
            <h3 className="font-medium">1. In your identity provider, create a SAML app with:</h3>
            {copyRow("Entity ID", conn.sp_entity_id)}
            {copyRow("ACS URL", conn.acs_url)}
            {copyRow("Metadata", conn.metadata_url)}
            <p className="text-xs text-muted">Name ID format: email address. Assign the people who should have access.</p>
            {isOwner && <p className="text-xs text-muted">Changing the domain or IdP details later needs a new DNS record, so nobody can quietly repoint sign-in.</p>}
          </section>
          <section className="space-y-1.5">
            <h3 className="font-medium">2. Prove you own {conn.domain}: add this DNS record</h3>
            {copyRow("TXT name", conn.dns.name)}
            {copyRow("TXT value", conn.dns.value)}
            {conn.verified ? (
              <p className="text-success">✓ Verified</p>
            ) : isOwner ? (
              <Button size="sm" loading={verify.isPending} onClick={() => verify.mutate()}>
                Check DNS record
              </Button>
            ) : (
              <p className="text-muted">Not verified yet.</p>
            )}
          </section>
          <section className="space-y-1.5">
            <h3 className="font-medium">3. Sign in once with SSO, then decide whether to require it</h3>
            <p className="text-muted">
              {conn.last_success_at ? `Last successful SSO sign-in ${relative(conn.last_success_at)}.` : "No one has signed in with SSO yet: sign out and choose \"Sign in with SSO\" to test it."}
            </p>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                className="size-4 accent-[var(--color-accent)]"
                checked={conn.enforce}
                disabled={!isOwner || enforce.isPending || (!conn.enforce && (!conn.verified || !conn.last_success_at))}
                onChange={(e) => enforce.mutate(e.target.checked)}
              />
              Require SSO for everyone at {conn.domain} (email links, passkeys and Google/Microsoft sign-in stop working for them, and
              their other sessions are signed out)
            </label>
          </section>
          {!isOwner ? (
            <p className="text-xs text-muted">Only the workspace owner can change single sign-on.</p>
          ) : (
          <div className="flex gap-2">
            <Button size="sm" onClick={() => setEditing(true)}>
              Edit settings
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="text-danger"
              onClick={async () => {
                if (await confirm({ title: "Turn off single sign-on?", body: `People at ${conn.domain} will sign in with email links again.`, action: "Turn off", danger: true })) remove.mutate();
              }}
            >
              Turn off SSO
            </Button>
          </div>
          )}
        </div>
      )}
    </Card>
  );
}
