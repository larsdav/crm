import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, Field, Input, Select, TypeToConfirm, useToast } from "../components/ui";
import { api, ApiError, type FieldDef } from "../lib/api";
import { guessField, IMPORT_FIELDS, parseCsv } from "../lib/csv";
import { TYPE_LABEL } from "../lib/format";
import { useFields, useMe, useMembers, useObjects, invalidateWorkspace } from "../lib/hooks";
import { clearOfflineData } from "../lib/offline";
import type { ObjectDef } from "../lib/api";
import { ApiKeys, Automations, Duplicates, Webhooks } from "./Automation";
import { SwitchCrm } from "./Importer";
import { ProductsCard, QuoteSettingsCard } from "./QuoteSettings";
import { startRegistration } from "@simplewebauthn/browser";

export function SettingsPage() {
  const { isAdmin, canEdit, role } = useWorkspace();
  return (
    <div className="mx-auto max-w-3xl space-y-6 p-4 md:p-8">
      <h1 className="text-xl font-semibold">Settings</h1>
      <EmailCapture />
      {isAdmin && <WorkspaceSettings />}
      <Members />
      {isAdmin && <CustomObjects />}
      {isAdmin && <CustomFields />}
      {isAdmin && <QuoteSettingsCard />}
      {isAdmin && <ProductsCard />}
      {canEdit && <Automations />}
      {canEdit && <Duplicates />}
      {canEdit && <SwitchCrm />}
      {canEdit && <Import />}
      {isAdmin && <Export />}
      {role === "owner" && <Backups />}
      {isAdmin && <ApiKeys />}
      {isAdmin && <Webhooks />}
      <Passkeys />
      <Account />
    </div>
  );
}

function EmailCapture() {
  const { inboundAddress, wid, isAdmin } = useWorkspace();
  const toast = useToast();
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ["w", wid, "email-settings"], queryFn: () => api<{ capture_replies: boolean }>(`/w/${wid}/email-settings`) });
  const toggle = useMutation({
    mutationFn: (on: boolean) => api(`/w/${wid}/email-settings`, { method: "PUT", body: { capture_replies: on } }),
    onSuccess: (_d, on) => {
      qc.invalidateQueries({ queryKey: ["w", wid, "email-settings"] });
      toast({ message: on ? "Replies will be captured" : "Reply capture off", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  return (
    <Card title="Email capture">
      <p className="mb-3 text-sm text-muted">
        BCC this address on emails you send, or forward emails you receive. They're logged to the right people, companies and open deals.
        New contacts are created automatically. Only emails sent from members' addresses are accepted.
      </p>
      <div className="flex gap-2">
        <Input readOnly value={inboundAddress} aria-label="Forwarding address" onFocus={(e) => e.target.select()} />
        <Button
          onClick={async () => {
            await navigator.clipboard.writeText(inboundAddress);
            toast({ message: "Address copied", tone: "info" });
          }}
        >
          Copy
        </Button>
      </div>
      <label className="mt-4 flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={!!settings.data?.capture_replies}
          disabled={!isAdmin || toggle.isPending || settings.isLoading}
          onChange={(e) => toggle.mutate(e.target.checked)}
        />
        <span>
          Capture replies to emails sent from the CRM
          <span className="block text-xs text-muted">
            Replies come back through the CRM, are logged on the person's timeline, and are passed on to the rep's inbox with attachments. Replying
            to them goes straight to the customer. Only replies from verified senders are logged.{!isAdmin && " Only admins can change this."}
          </span>
        </span>
      </label>
    </Card>
  );
}

function WorkspaceSettings() {
  const { wid, role } = useWorkspace();
  const me = useMe();
  const qc = useQueryClient();
  const toast = useToast();
  const current = me.data?.workspaces.find((w) => w.id === wid)?.name ?? "";
  const [name, setName] = useState(current);
  const save = useMutation({
    mutationFn: () => api(`/w/${wid}`, { method: "PATCH", body: { name } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["me"] });
      toast({ message: "Saved", tone: "info" });
    },
  });
  return (
    <Card title="Workspace">
      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <div className="flex-1">
          <Field label="Name" error={save.error?.message}>
            {(p) => <Input {...p} value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
        </div>
        <Button type="submit" loading={save.isPending} disabled={!name.trim() || name === current}>
          Save
        </Button>
      </form>
      {role === "owner" && <DeleteWorkspace name={current} />}
    </Card>
  );
}

function DeleteWorkspace({ name }: { name: string }) {
  const { wid } = useWorkspace();
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const del = useMutation({
    mutationFn: () => api(`/w/${wid}`, { method: "DELETE", body: { confirm_name: name } }),
    onSuccess: async () => {
      localStorage.removeItem("last-workspace");
      await qc.invalidateQueries({ queryKey: ["me"] });
      navigate({ to: "/" });
    },
  });
  return (
    <div className="mt-5 border-t border-border pt-4">
      <p className="text-sm font-medium text-danger">Danger zone</p>
      <p className="mb-2 text-xs text-muted">Deletes every record, email, export and backup in this workspace for everyone. This can't be undone.</p>
      <Button variant="danger" size="sm" onClick={() => setOpen(true)}>
        Delete workspace…
      </Button>
      <TypeToConfirm
        open={open}
        onClose={() => setOpen(false)}
        title="Delete workspace"
        description={<>All members lose access immediately and all data is permanently deleted. Download an export first if you might need it.</>}
        phrase={name}
        action="Delete workspace"
        pending={del.isPending}
        error={del.error?.message}
        onConfirm={() => del.mutate()}
      />
    </div>
  );
}

function Members() {
  const { wid, isAdmin, userId, role: myRole } = useWorkspace();
  const members = useMembers(wid);
  const qc = useQueryClient();
  const toast = useToast();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("member");
  const [devLink, setDevLink] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["w", wid, "members"] });
  const invite = useMutation({
    mutationFn: () => api<{ dev_link?: string }>(`/w/${wid}/invites`, { body: { email, role } }),
    onSuccess: (r) => {
      setEmail("");
      setDevLink(r.dev_link ?? null);
      refresh();
      toast({ message: "Invite sent", tone: "info" });
    },
  });
  const changeRole = useMutation({
    mutationFn: ({ uid, role }: { uid: string; role: string }) => api(`/w/${wid}/members/${uid}`, { method: "PATCH", body: { role } }),
    onSuccess: refresh,
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const removeMember = useMutation({
    mutationFn: (uid: string) => api(`/w/${wid}/members/${uid}`, { method: "DELETE" }),
    onSuccess: refresh,
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const revoke = useMutation({ mutationFn: (id: string) => api(`/w/${wid}/invites/${id}`, { method: "DELETE" }), onSuccess: refresh });
  const transfer = useMutation({
    mutationFn: (uid: string) => api(`/w/${wid}/transfer-ownership`, { body: { user_id: uid } }),
    onSuccess: () => {
      refresh();
      qc.invalidateQueries({ queryKey: ["me"] });
      toast({ message: "Ownership transferred", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  return (
    <Card title="Members">
      <ul className="divide-y divide-border">
        {members.data?.members.map((m) => (
          <li key={m.id} className="flex items-center gap-3 py-2 text-sm">
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium">{m.name ?? m.email}</p>
              {m.name && <p className="truncate text-xs text-muted">{m.email}</p>}
            </div>
            {isAdmin && m.role !== "owner" && m.id !== userId ? (
              <>
                <Select aria-label={`Role for ${m.email}`} className="w-28" value={m.role} onChange={(e) => changeRole.mutate({ uid: m.id, role: e.target.value })}>
                  <option value="admin">Admin</option>
                  <option value="member">Member</option>
                  <option value="viewer">Viewer</option>
                </Select>
                {myRole === "owner" && (
                  <Button size="sm" variant="ghost" onClick={() => confirm(`Make ${m.name ?? m.email} the owner? You'll become an admin.`) && transfer.mutate(m.id)}>
                    Make owner
                  </Button>
                )}
                <Button size="sm" variant="ghost" className="text-danger" onClick={() => removeMember.mutate(m.id)}>
                  Remove
                </Button>
              </>
            ) : (
              <Badge>{m.role}</Badge>
            )}
          </li>
        ))}
        {members.data?.invites.map((i) => (
          <li key={i.id} className="flex items-center gap-3 py-2 text-sm">
            <p className="min-w-0 flex-1 truncate text-muted">{i.email}</p>
            <Badge tone="warning">invited · {i.role}</Badge>
            <Button size="sm" variant="ghost" onClick={() => revoke.mutate(i.id)}>
              Revoke
            </Button>
          </li>
        ))}
      </ul>
      {isAdmin && (
        <form
          className="mt-4 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            invite.mutate();
          }}
        >
          <div className="min-w-48 flex-1">
            <Field label="Invite by email" error={invite.error?.message}>
              {(p) => <Input {...p} type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="teammate@company.com" />}
            </Field>
          </div>
          <Select aria-label="Role" className="w-28" value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="member">Member</option>
            <option value="admin">Admin</option>
            <option value="viewer">Viewer</option>
          </Select>
          <Button type="submit" variant="primary" loading={invite.isPending} disabled={!email}>
            Invite
          </Button>
        </form>
      )}
      {devLink && (
        <p className="mt-2 break-all text-xs text-muted">
          Development invite link: <a className="text-accent underline" href={devLink}>{devLink}</a>
        </p>
      )}
    </Card>
  );
}

const ICONS = ["▣", "📁", "📄", "📦", "🧾", "🛠", "🎫", "🏠", "🚚", "⭐"];

/** Admins define extra record types (Projects, Contracts, Properties…) beyond people, companies and deals. */
function CustomObjects() {
  const { wid } = useWorkspace();
  const objects = useObjects(wid);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [singular, setSingular] = useState("");
  const [plural, setPlural] = useState("");
  const [icon, setIcon] = useState(ICONS[1]);
  const [links, setLinks] = useState({ companies: true, people: false, deals: false });
  const [deleting, setDeleting] = useState<ObjectDef | null>(null);
  const refresh = () => invalidateWorkspace(qc, wid, "objects", "fields");
  const create = useMutation({
    mutationFn: () => api<ObjectDef>(`/w/${wid}/objects`, { body: { singular, plural: plural || `${singular}s`, icon, links } }),
    onSuccess: (o) => {
      setSingular("");
      setPlural("");
      refresh();
      navigate({ to: "/w/$wid/o/$oid", params: { wid, oid: o.id } });
    },
  });
  const toggle = useMutation({
    mutationFn: (v: { id: string; links: Record<string, boolean> }) => api(`/w/${wid}/objects/${v.id}`, { method: "PATCH", body: { links: v.links } }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/objects/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      setDeleting(null);
      refresh();
    },
  });
  const LINKS = [
    ["companies", "Companies"],
    ["people", "People"],
    ["deals", "Deals"],
  ] as const;
  return (
    <Card title="Custom objects">
      <p className="mb-3 text-sm text-muted">
        Track things beyond people, companies and deals, like projects, contracts, properties or tickets. Each gets its own page, fields, timeline
        and tasks, and can link to companies, people or deals.
      </p>
      {objects.data?.length ? (
        <ul className="mb-4 divide-y divide-border">
          {objects.data.map((o) => (
            <li key={o.id} className="flex flex-wrap items-center gap-3 py-2 text-sm">
              <span aria-hidden>{o.icon}</span>
              <span className="min-w-32 flex-1 font-medium">
                {o.plural} <span className="text-xs font-normal text-muted">({o.record_count})</span>
              </span>
              <fieldset className="flex gap-3 text-xs text-muted">
                <legend className="sr-only">{o.plural} link to</legend>
                {LINKS.map(([k, label]) => (
                  <label key={k} className="flex items-center gap-1">
                    <input
                      type="checkbox"
                      checked={!!o[`link_${k}`]}
                      onChange={(e) => toggle.mutate({ id: o.id, links: { [k]: e.target.checked } })}
                    />
                    {label}
                  </label>
                ))}
              </fieldset>
              <Button size="sm" variant="ghost" className="text-danger" onClick={() => setDeleting(o)}>
                Delete
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <form
        className="grid gap-2 sm:grid-cols-[auto_1fr_1fr_auto] sm:items-end"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <Field label="Icon">
          {(p) => (
            <Select {...p} value={icon} onChange={(e) => setIcon(e.target.value)} className="w-16">
              {ICONS.map((i) => (
                <option key={i} value={i}>
                  {i}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Name (one)" error={create.error?.message}>
          {(p) => <Input {...p} value={singular} onChange={(e) => setSingular(e.target.value)} placeholder="Project" />}
        </Field>
        <Field label="Name (many)">
          {(p) => <Input {...p} value={plural} onChange={(e) => setPlural(e.target.value)} placeholder={singular ? `${singular}s` : "Projects"} />}
        </Field>
        <Button type="submit" loading={create.isPending} disabled={!singular.trim()}>
          Add object
        </Button>
        <fieldset className="flex flex-wrap gap-4 text-sm sm:col-span-4">
          <legend className="mb-1 text-xs text-muted">Can link to</legend>
          {LINKS.map(([k, label]) => (
            <label key={k} className="flex items-center gap-1.5">
              <input type="checkbox" checked={links[k]} onChange={(e) => setLinks((l) => ({ ...l, [k]: e.target.checked }))} />
              {label}
            </label>
          ))}
        </fieldset>
      </form>
      <TypeToConfirm
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title={`Delete ${deleting?.plural ?? ""}`}
        description={
          <>
            Removes this object type and its {deleting?.record_count ?? 0} records from the CRM. Their data stays in backups for 30 days.
          </>
        }
        phrase={deleting?.plural ?? ""}
        action="Delete"
        pending={remove.isPending}
        error={remove.error?.message}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
      />
    </Card>
  );
}

function CustomFields() {
  const { wid } = useWorkspace();
  const fields = useFields(wid);
  const objects = useObjects(wid);
  const qc = useQueryClient();
  const toast = useToast();
  const [objectType, setObjectType] = useState<FieldDef["object_type"]>("deals");
  const scopeLabel = (t: string) => TYPE_LABEL[t]?.many ?? objects.data?.find((o) => o.id === t)?.plural;
  const [label, setLabel] = useState("");
  const [type, setType] = useState<FieldDef["type"]>("text");
  const [options, setOptions] = useState("");
  const refresh = () => qc.invalidateQueries({ queryKey: ["w", wid, "fields"] });
  const create = useMutation({
    mutationFn: () =>
      api(`/w/${wid}/fields`, {
        body: {
          object_type: objectType,
          label,
          type,
          options: type === "select" ? options.split(",").map((o) => o.trim()).filter(Boolean) : undefined,
        },
      }),
    onSuccess: () => {
      setLabel("");
      setOptions("");
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/fields/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  return (
    <Card title="Custom fields">
      {fields.data?.length ? (
        <ul className="mb-4 divide-y divide-border">
          {fields.data.filter((f) => scopeLabel(f.object_type)).map((f) => (
            <li key={f.id} className="flex items-center gap-3 py-2 text-sm">
              <span className="flex-1">
                {f.label} <span className="text-xs text-muted">({f.type}{f.options.length ? `: ${f.options.join(", ")}` : ""})</span>
              </span>
              <Badge>{scopeLabel(f.object_type)}</Badge>
              <Button
                size="sm"
                variant="ghost"
                className="text-danger"
                onClick={() => confirm(`Delete "${f.label}" and its values on every record?`) && remove.mutate(f.id)}
              >
                Delete
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mb-4 text-sm text-muted">Add fields that match how you sell, like lead source, product interest or contract term.</p>
      )}
      <form
        className="grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-end"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <Field label="Label" error={create.error?.message}>
          {(p) => <Input {...p} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Lead source" />}
        </Field>
        <Field label="Applies to">
          {(p) => (
            <Select {...p} value={objectType} onChange={(e) => setObjectType(e.target.value as FieldDef["object_type"])}>
              <option value="deals">Deals</option>
              <option value="people">People</option>
              <option value="companies">Companies</option>
              {objects.data?.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.plural}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Type">
          {(p) => (
            <Select {...p} value={type} onChange={(e) => setType(e.target.value as FieldDef["type"])}>
              {["text", "number", "date", "select", "checkbox", "url"].map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Button type="submit" loading={create.isPending} disabled={!label.trim()}>
          Add field
        </Button>
        {type === "select" && (
          <div className="sm:col-span-4">
            <Field label="Options (comma-separated)">
              {(p) => <Input {...p} value={options} onChange={(e) => setOptions(e.target.value)} placeholder="Inbound, Referral, Outbound" />}
            </Field>
          </div>
        )}
      </form>
    </Card>
  );
}

function Import() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  // "people", "companies", or "records:<custom object id>"
  const [type, setType] = useState<string>("people");
  const [rows, setRows] = useState<string[][] | null>(null);
  const [mapping, setMapping] = useState<string[]>([]);
  const [result, setResult] = useState<{ created: number; skipped: { index: number; reason: string }[] } | null>(null);
  const objects = useObjects(wid);
  const allFields = useFields(wid);
  const objectId = type.startsWith("records:") ? type.slice(8) : null;
  const objectDef = objects.data?.find((o) => o.id === objectId);
  const fields: readonly { key: string; label: string; aliases: readonly string[] }[] = objectId
    ? [
        { key: "name", label: "Name", aliases: ["name", "title", `${objectDef?.singular.toLowerCase() ?? ""} name`] },
        ...(objectDef?.link_companies ? [{ key: "company", label: "Company name", aliases: ["company", "company name", "organization", "account"] }] : []),
        ...(allFields.data ?? [])
          .filter((f) => f.object_type === objectId)
          .map((f) => ({ key: `custom.${f.key}`, label: f.label, aliases: [f.label.toLowerCase(), f.key.replace(/_/g, " ")] })),
      ]
    : IMPORT_FIELDS[type as "people" | "companies"];
  const required = type === "people" ? "first_name" : "name";
  const many = objectDef?.plural.toLowerCase() ?? TYPE_LABEL[type]?.many.toLowerCase() ?? "records";

  const onFile = async (file: File | undefined) => {
    setResult(null);
    if (!file) return;
    if (file.size > 5_000_000) return alert("Please split files larger than 5 MB.");
    const parsed = parseCsv(await file.text());
    setRows(parsed);
    setMapping((parsed[0] ?? []).map((h) => guessField(h, fields as unknown as { key: string; aliases: string[] }[])));
  };

  const run = useMutation({
    mutationFn: async () => {
      const data = rows!.slice(1).map((r) => Object.fromEntries(mapping.map((k, i) => [k, r[i] ?? ""]).filter(([k]) => k)));
      let created = 0;
      const skipped: { index: number; reason: string }[] = [];
      for (let i = 0; i < data.length; i += 1000) {
        const path = objectId ? `/w/${wid}/import/records?object_id=${objectId}` : `/w/${wid}/import/${type}`;
        const res = await api<{ created: number; skipped: { index: number; reason: string }[] }>(path, {
          body: { rows: data.slice(i, i + 1000) },
        });
        created += res.created;
        skipped.push(...res.skipped.map((s) => ({ ...s, index: s.index + i + 2 })));
      }
      return { created, skipped };
    },
    onSuccess: (r) => {
      setResult(r);
      setRows(null);
      invalidateWorkspace(qc, wid);
    },
  });

  return (
    <Card title="Import from CSV">
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Import">
          {(p) => (
            <Select {...p} value={type} onChange={(e) => { setType(e.target.value); setRows(null); }}>
              <option value="people">People</option>
              <option value="companies">Companies</option>
              {objects.data?.map((o) => (
                <option key={o.id} value={`records:${o.id}`}>
                  {o.plural}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="CSV file" hint="Exports from HubSpot, Pipedrive, Salesforce and spreadsheets work.">
          {(p) => <Input {...p} type="file" accept=".csv,text/csv" onChange={(e) => onFile(e.target.files?.[0])} className="h-auto py-1.5" />}
        </Field>
      </div>
      {rows && rows.length > 1 && (
        <div className="mt-4 space-y-3">
          <p className="text-sm text-muted">{rows.length - 1} rows found. Match your columns to CRM fields:</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {rows[0].map((h, i) => (
              <label key={i} className="flex items-center gap-2 text-sm">
                <span className="w-32 truncate" title={h}>{h || `Column ${i + 1}`}</span>
                <Select value={mapping[i]} onChange={(e) => setMapping((m) => m.map((x, j) => (j === i ? e.target.value : x)))}>
                  <option value="">Skip</option>
                  {fields.map((f) => (
                    <option key={f.key} value={f.key}>{f.label}</option>
                  ))}
                </Select>
              </label>
            ))}
          </div>
          <Button variant="primary" loading={run.isPending} onClick={() => run.mutate()}
            disabled={!mapping.includes(required)}>
            Import {rows.length - 1} rows
          </Button>
          {run.error && <p className="text-sm text-danger">{run.error instanceof ApiError ? run.error.message : "Import failed"}</p>}
        </div>
      )}
      {result && (
        <div className="mt-4 text-sm" role="status">
          <p>Imported {result.created} {many}.</p>
          {result.skipped.length > 0 && (
            <details className="mt-1">
              <summary className="cursor-pointer text-muted">{result.skipped.length} rows skipped</summary>
              <ul className="mt-1 max-h-40 overflow-auto text-xs text-muted">
                {result.skipped.map((s) => <li key={s.index}>Row {s.index}: {s.reason}</li>)}
              </ul>
            </details>
          )}
        </div>
      )}
    </Card>
  );
}

interface Job {
  id: string;
  status: "running" | "done" | "failed";
  rows: number;
  bytes: number;
  created_at: number;
  error: string | null;
}

function Export() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const jobs = useQuery({
    queryKey: ["w", wid, "exports"],
    queryFn: () => api<{ items: Job[] }>(`/w/${wid}/exports`),
    refetchInterval: (q) => (q.state.data?.items.some((j) => j.status === "running") ? 2000 : false),
  });
  const start = useMutation({
    mutationFn: () => api(`/w/${wid}/exports`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["w", wid, "exports"] }),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  return (
    <Card title="Export">
      <p className="mb-3 text-sm text-muted">
        Everything (records, relationships, timeline, custom fields, automations and the audit log) as one NDJSON file: one JSON object per line.
        Large workspaces are exported in the background. Exports are kept for 7 days.
      </p>
      <Button onClick={() => start.mutate()} loading={start.isPending} disabled={jobs.data?.items.some((j) => j.status === "running")}>
        Start export
      </Button>
      <ul className="mt-3 divide-y divide-border">
        {jobs.data?.items.map((j) => (
          <li key={j.id} className="flex items-center gap-3 py-2 text-sm">
            <span className="flex-1">{new Date(j.created_at).toLocaleString()}</span>
            {j.status === "running" && <Badge tone="accent">preparing…</Badge>}
            {j.status === "failed" && <Badge tone="danger">failed</Badge>}
            {j.status === "done" && (
              <>
                <span className="text-xs text-muted">{j.rows.toLocaleString()} rows · {(j.bytes / 1_048_576).toFixed(1)} MB</span>
                <a className="text-accent hover:underline" href={`/api/w/${wid}/exports/${j.id}/download`} download>
                  Download
                </a>
              </>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

function Backups() {
  const { wid } = useWorkspace();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const backups = useQuery({ queryKey: ["w", wid, "backups"], queryFn: () => api<{ items: Job[] }>(`/w/${wid}/backups`) });
  const restore = useMutation({
    mutationFn: (id: string) => api<{ workspace_id: string }>(`/w/${wid}/backups/${id}/restore`, { method: "POST" }),
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: ["me"] });
      toast({ message: "Restoring into a new workspace. Data appears as it's copied.", tone: "info" });
      navigate({ to: "/w/$wid", params: { wid: r.workspace_id } });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const done = backups.data?.items.filter((b) => b.status === "done") ?? [];
  return (
    <Card title="Backups">
      <p className="mb-3 text-sm text-muted">
        Automatic nightly backups, kept for 30 days. Restoring creates a <strong>new</strong> workspace from the backup, so your live data is never
        overwritten. Compare the two, then keep whichever you need.
      </p>
      {done.length === 0 ? (
        <p className="text-sm text-muted">The first backup runs tonight.</p>
      ) : (
        <ul className="divide-y divide-border">
          {done.slice(0, 30).map((b) => (
            <li key={b.id} className="flex items-center gap-3 py-2 text-sm">
              <span className="flex-1">{new Date(b.created_at).toLocaleDateString(undefined, { dateStyle: "full" })}</span>
              <span className="text-xs text-muted">{b.rows.toLocaleString()} rows</span>
              <Button
                size="sm"
                loading={restore.isPending && restore.variables === b.id}
                onClick={() => confirm("Restore this backup into a new workspace?") && restore.mutate(b.id)}
              >
                Restore…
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
  const list = useQuery({
    queryKey: ["passkeys"],
    queryFn: () => api<{ items: { id: string; name: string; created_at: number; last_used_at: number | null }[] }>("/auth/passkeys"),
  });
  const add = useMutation({
    mutationFn: async () => {
      const { challenge_id, options } = await api<{ challenge_id: string; options: never }>("/auth/passkeys/register/options", { method: "POST" });
      const response = await startRegistration({ optionsJSON: options });
      const name = /Mac|iPhone|iPad/.test(navigator.userAgent) ? "Apple device" : /Android/.test(navigator.userAgent) ? "Android" : /Windows/.test(navigator.userAgent) ? "Windows" : "Passkey";
      return api("/auth/passkeys/register/verify", { body: { challenge_id, response, name } });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["passkeys"] });
      toast({ message: "Passkey added. You can now sign in with it.", tone: "info" });
    },
    onError: (e) => !/NotAllowedError|AbortError/.test(`${e.name} ${e.message}`) && toast({ message: e.message, tone: "error" }),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/auth/passkeys/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["passkeys"] }),
  });
  return (
    <Card title="Passkeys">
      <p className="mb-3 text-sm text-muted">Sign in with your fingerprint, face or device PIN: faster than email links and phishing-resistant.</p>
      <ul className="mb-3 divide-y divide-border">
        {list.data?.items.map((p) => (
          <li key={p.id} className="flex items-center gap-3 py-2 text-sm">
            <span className="flex-1">
              🔑 {p.name}
              <span className="ml-2 text-xs text-muted">{p.last_used_at ? `last used ${new Date(p.last_used_at).toLocaleDateString()}` : "never used"}</span>
            </span>
            <Button size="sm" variant="ghost" className="text-danger" onClick={() => confirm(`Remove "${p.name}"?`) && remove.mutate(p.id)}>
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

function Account() {
  const me = useMe();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const [name, setName] = useState(me.data?.user.name ?? "");
  const save = useMutation({
    mutationFn: () => api("/me", { method: "PATCH", body: { name } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["me"] });
      qc.invalidateQueries({ queryKey: ["w"] });
      toast({ message: "Saved", tone: "info" });
    },
  });
  const digest = useMutation({
    mutationFn: (on: boolean) => api("/me/preferences", { method: "PATCH", body: { digest: on } }),
    onSuccess: (_d, on) => {
      qc.invalidateQueries({ queryKey: ["me"] });
      toast({ message: on ? "Daily summary on" : "Daily summary off", tone: "info" });
    },
  });
  const [deleting, setDeleting] = useState(false);
  const delAccount = useMutation({
    mutationFn: () => api("/me", { method: "DELETE", body: { confirm_email: me.data?.user.email } }),
    onSuccess: async () => {
      qc.clear();
      await clearOfflineData();
      navigate({ to: "/login", search: { next: undefined } });
    },
  });
  const logoutAll = useMutation({
    mutationFn: () => api("/auth/logout-all", { method: "POST" }),
    onSuccess: async () => {
      qc.clear();
      await clearOfflineData();
      navigate({ to: "/login", search: { next: undefined } });
    },
  });
  return (
    <Card title="Your account">
      <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <div className="flex-1">
          <Field label="Display name" hint={me.data?.user.email}>
            {(p) => <Input {...p} value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
        </div>
        <Button type="submit" loading={save.isPending} disabled={!name.trim()}>Save</Button>
      </form>
      <label className="mt-4 flex items-start gap-2 text-sm">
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
      <div className="mt-4 flex flex-wrap gap-2">
        <Button variant="ghost" onClick={() => logoutAll.mutate()} loading={logoutAll.isPending}>
          Sign out of all devices
        </Button>
        <Button variant="ghost" className="text-danger" onClick={() => setDeleting(true)}>
          Delete my account…
        </Button>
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
