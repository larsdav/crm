import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { type FormEvent, Fragment, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, cx, Field, FieldAction, Input, QueryError, Select, SkeletonList, Spinner, TypeToConfirm, useConfirm, useCopy, useToast } from "../components/ui";
import { api, ApiError, type FieldDef, type NotifyPrefs, type TrashItem } from "../lib/api";
import { guessField, IMPORT_FIELDS } from "../lib/csv";
import { parseCsvFile } from "../lib/parseCsvFile";
import { relative, TYPE_LABEL } from "../lib/format";
import { invalidateConfig, invalidateRecords, useFields, useMe, useMembers, useObjects } from "../lib/hooks";
import { clearOfflineData } from "../lib/offline";
import type { ObjectDef } from "../lib/api";
import { ApiKeys, Automations, Duplicates, Webhooks } from "./Automation";
import { LeadRoutingCard, ReassignMemberDialog, StagePlaybooksCard, VisibilitySettingsCard } from "./GrowthSettingsCards";
import { SwitchCrm } from "./Importer";
import { ProductsCard, QuoteSettingsCard } from "./QuoteSettings";
import { AuditLogCard, CalendarFeedCard, EmailTemplatesCard, LeadFormsCard, SampleDataCard, SequencesCard } from "./ExtrasSettings";
import { BookingLinksCard, ChatAlertsCard, PipelineEditorCard, TagsManagerCard } from "./WorkspaceSettingsCards";
import type { Member } from "../lib/api";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface Section {
  id: string;
  label: string;
  /** Cards in this section the current role can see; a section with none is hidden. */
  cards: { key: string; show: boolean; el: () => ReactNode }[];
}

/**
 * Settings is split into sections, one open at a time (kept in the URL as ?section=…), so
 * opening Settings only loads what that section's cards need.
 */
export function SettingsPage() {
  const { isAdmin, canEdit, role } = useWorkspace();
  const { section: requested } = useSearch({ from: "/w/$wid/settings" });
  const navigate = useNavigate({ from: "/w/$wid/settings" });
  const owner = role === "owner";
  const sections: Section[] = [
    { id: "workspace", label: "Workspace", cards: [{ key: "workspace", show: isAdmin, el: () => <WorkspaceSettings /> }] },
    {
      id: "people",
      label: "People & access",
      cards: [
        { key: "members", show: true, el: () => <Members /> },
        { key: "visibility", show: isAdmin, el: () => <VisibilitySettingsCard /> },
        { key: "audit", show: isAdmin, el: () => <AuditLogCard /> },
      ],
    },
    {
      id: "data",
      label: "Data",
      cards: [
        { key: "import", show: canEdit, el: () => <Import /> },
        { key: "switch", show: canEdit, el: () => <SwitchCrm /> },
        { key: "duplicates", show: canEdit, el: () => <Duplicates /> },
        { key: "trash", show: canEdit, el: () => <TrashCard /> },
        { key: "sample-data", show: isAdmin, el: () => <SampleDataCard /> },
        { key: "export", show: isAdmin, el: () => <Export /> },
        { key: "backups", show: owner, el: () => <Backups /> },
        { key: "rewind", show: owner, el: () => <Rewind /> },
      ],
    },
    {
      id: "customise",
      label: "Customise",
      cards: [
        { key: "pipelines", show: isAdmin, el: () => <PipelineEditorCard /> },
        { key: "playbooks", show: isAdmin, el: () => <StagePlaybooksCard /> },
        { key: "lead-routing", show: isAdmin, el: () => <LeadRoutingCard /> },
        { key: "tags", show: canEdit, el: () => <TagsManagerCard /> },
        { key: "objects", show: isAdmin, el: () => <CustomObjects /> },
        { key: "fields", show: isAdmin, el: () => <CustomFields /> },
        { key: "email-templates", show: true, el: () => <EmailTemplatesCard /> },
        { key: "sequences", show: canEdit, el: () => <SequencesCard /> },
        { key: "automations", show: canEdit, el: () => <Automations /> },
        { key: "quotes", show: isAdmin, el: () => <QuoteSettingsCard /> },
        { key: "products", show: isAdmin, el: () => <ProductsCard /> },
      ],
    },
    {
      id: "integrations",
      label: "Integrations",
      cards: [
        { key: "email", show: true, el: () => <EmailCapture /> },
        { key: "chat-alerts", show: isAdmin, el: () => <ChatAlertsCard /> },
        { key: "lead-forms", show: isAdmin, el: () => <LeadFormsCard /> },
        { key: "api-keys", show: isAdmin, el: () => <ApiKeys /> },
        { key: "webhooks", show: isAdmin, el: () => <Webhooks /> },
      ],
    },
    {
      id: "account",
      label: "Your account",
      cards: [
        { key: "account", show: true, el: () => <Account /> },
        { key: "booking-links", show: canEdit, el: () => <BookingLinksCard /> },
        { key: "calendar-feed", show: true, el: () => <CalendarFeedCard /> },
        { key: "passkeys", show: true, el: () => <Passkeys /> },
      ],
    },
  ].filter((x) => x.cards.some((c) => c.show));
  const active = sections.find((x) => x.id === requested) ?? sections[0];
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const activeIndex = sections.indexOf(active);
  // On phones the tabs are a sideways-scrolling row: keep the open one in view (e.g. after following a link).
  useEffect(() => {
    tabs.current[activeIndex]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeIndex]);
  const open = (id: string, focus?: number) => {
    navigate({ search: { section: id }, replace: true });
    if (focus !== undefined) tabs.current[focus]?.focus();
  };
  // Arrow keys move between tabs (and open them), as screen-reader users expect of a tab list.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = activeIndex;
    const next =
      e.key === "ArrowDown" || e.key === "ArrowRight" ? (i + 1) % sections.length
      : e.key === "ArrowUp" || e.key === "ArrowLeft" ? (i - 1 + sections.length) % sections.length
      : e.key === "Home" ? 0
      : e.key === "End" ? sections.length - 1
      : -1;
    if (next < 0) return;
    e.preventDefault();
    open(sections[next].id, next);
  };

  return (
    <div className="mx-auto max-w-5xl p-4 md:p-8">
      <h1 className="mb-4 text-xl font-semibold">Settings</h1>
      <div className="grid grid-cols-1 gap-6 md:grid-cols-[180px_minmax(0,1fr)]">
        <div
          role="tablist"
          aria-label="Settings sections"
          aria-orientation="vertical"
          onKeyDown={onKeyDown}
          // A row that scrolls sideways on phones, a column beside the content from md up.
          className="-mx-4 flex min-w-0 gap-1 overflow-x-auto border-b border-border px-4 pb-2 md:mx-0 md:flex-col md:self-start md:overflow-visible md:border-0 md:p-0"
        >
          {sections.map((x, i) => (
            <button
              key={x.id}
              ref={(el) => {
                tabs.current[i] = el;
              }}
              type="button"
              role="tab"
              id={`settings-tab-${x.id}`}
              aria-selected={x === active}
              aria-controls="settings-panel"
              tabIndex={x === active ? 0 : -1}
              onClick={() => open(x.id)}
              className={cx(
                "h-9 shrink-0 whitespace-nowrap rounded-md px-3 text-left text-sm",
                x === active ? "bg-accent-soft font-medium text-accent" : "text-muted hover:bg-surface-2 hover:text-fg",
              )}
            >
              {x.label}
            </button>
          ))}
        </div>
        {/* Only the open section is mounted, so only its cards fetch anything. */}
        <div key={active.id} role="tabpanel" id="settings-panel" aria-labelledby={`settings-tab-${active.id}`} tabIndex={-1} className="min-w-0 space-y-6 focus:outline-none">
          {active.cards.filter((c) => c.show).map((c) => (
            <Fragment key={c.key}>{c.el()}</Fragment>
          ))}
        </div>
      </div>
    </div>
  );
}

function EmailCapture() {
  const { inboundAddress, wid, isAdmin } = useWorkspace();
  const toast = useToast();
  const qc = useQueryClient();
  const settings = useQuery({
    queryKey: ["w", wid, "email-settings"],
    queryFn: () => api<{ capture_replies: boolean; track_opens: boolean; track_clicks: boolean }>(`/w/${wid}/email-settings`),
  });
  const save = useMutation({
    mutationFn: (patch: { capture_replies: boolean; track_opens: boolean; track_clicks: boolean }) =>
      api(`/w/${wid}/email-settings`, { method: "PUT", body: patch }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["w", wid, "email-settings"] });
      toast({ message: "Email settings updated", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const update = (partial: Partial<{ capture_replies: boolean; track_opens: boolean; track_clicks: boolean }>) => {
    if (!settings.data) return;
    save.mutate({ ...settings.data, ...partial });
  };
  const copy = useCopy();
  return (
    <Card title="Email capture & tracking">
      <p className="mb-3 text-sm text-muted">
        BCC this address on emails you send, or forward emails you receive. They're logged to the right people, companies and open deals.
        New contacts are created automatically. Only emails sent from members' addresses are accepted.
      </p>
      <div className="flex gap-2">
        <Input readOnly value={inboundAddress} aria-label="Forwarding address" onFocus={(e) => e.target.select()} />
        <Button onClick={() => copy(inboundAddress, "Address copied")}>Copy</Button>
      </div>
      <div className="mt-4 space-y-3">
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={!!settings.data?.capture_replies}
            disabled={!isAdmin || save.isPending || !settings.data}
            onChange={(e) => update({ capture_replies: e.target.checked })}
          />
          <span>
            Capture replies to emails sent from the CRM
            <span className="block text-xs text-muted">
              Replies come back through the CRM, are logged on the person's timeline, and are passed on to the rep's inbox with attachments. Replying
              to them goes straight to the customer. Only replies from verified senders are logged.{!isAdmin && " Only admins can change this."}
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={!!settings.data?.track_opens}
            disabled={!isAdmin || save.isPending || !settings.data}
            onChange={(e) => update({ track_opens: e.target.checked })}
          />
          <span>
            Track outbound &amp; sequence email opens
            <span className="block text-xs text-muted">
              Privacy-optional: off by default. Adds a tiny transparent pixel to emails sent from Clearline and notifies the sender on the first open.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={!!settings.data?.track_clicks}
            disabled={!isAdmin || save.isPending || !settings.data}
            onChange={(e) => update({ track_clicks: e.target.checked })}
          />
          <span>
            Track link clicks in outbound &amp; sequence emails
            <span className="block text-xs text-muted">
              Wraps public links in safe redirects and notifies the sender when a prospect clicks through.
            </span>
          </span>
        </label>
      </div>
      {settings.error && (
        <QueryError className="mt-3" error={settings.error} retry={() => settings.refetch()} title="Couldn't load email settings" />
      )}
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
  useEffect(() => {
    setName(current);
  }, [wid, current]);
  const save = useMutation({
    mutationFn: () => api(`/w/${wid}`, { method: "PATCH", body: { name: name.trim() } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["me"] });
      toast({ message: "Saved", tone: "info" });
    },
  });
  return (
    <Card title="Workspace">
      <form
        className="flex items-start gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim() && name.trim() !== current && !save.isPending) save.mutate();
        }}
      >
        <div className="min-w-0 flex-1">
          <Field label="Name" error={save.error?.message}>
            {(p) => <Input {...p} required maxLength={80} autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
        </div>
        <FieldAction>
          <Button type="submit" loading={save.isPending} disabled={!name.trim() || name.trim() === current}>
            Save
          </Button>
        </FieldAction>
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
  const confirm = useConfirm();
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [role, setRole] = useState("member");
  const [devLink, setDevLink] = useState<string | null>(null);
  const [reassigning, setReassigning] = useState<Member | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["w", wid, "members"] });
  const invite = useMutation({
    mutationFn: () => api<{ dev_link?: string }>(`/w/${wid}/invites`, { body: { email: email.trim(), role } }),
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
  const revoke = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/invites/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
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
      {members.isLoading && <SkeletonList rows={2} />}
      {members.error && <QueryError error={members.error} retry={() => members.refetch()} title="Couldn't load members" />}
      <ul className="divide-y divide-border">
        {members.data?.members.map((m) => (
          <li key={m.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium">{m.name ?? m.email}</p>
              {m.name && <p className="truncate text-xs text-muted">{m.email}</p>}
            </div>
            {isAdmin && (members.data?.members.length ?? 0) > 1 && (
              <Button size="sm" variant="ghost" onClick={() => setReassigning(m)}>
                Reassign
              </Button>
            )}
            {isAdmin && m.role !== "owner" && m.id !== userId ? (
              <>
                <Select aria-label={`Role for ${m.email}`} className="w-32" value={m.role} disabled={changeRole.isPending} onChange={(e) => changeRole.mutate({ uid: m.id, role: e.target.value })}>
                  <option value="admin">Admin</option>
                  <option value="member">Member</option>
                  <option value="viewer">Viewer</option>
                </Select>
                {myRole === "owner" && (
                  <Button size="sm" variant="ghost" loading={transfer.isPending && transfer.variables === m.id} onClick={async () => (await confirm({ title: `Make ${m.name ?? m.email} the owner?`, body: "They'll be able to delete the workspace and manage backups. You'll become an admin.", action: "Make owner" })) && transfer.mutate(m.id)}>
                    Make owner
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-danger"
                  loading={removeMember.isPending && removeMember.variables === m.id}
                  onClick={async () =>
                    (await confirm({ title: `Remove ${m.name ?? m.email}?`, body: "They lose access to this workspace straight away. Records they own stay as they are.", action: "Remove member", danger: true })) &&
                    removeMember.mutate(m.id)
                  }
                >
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
            <Button size="sm" variant="ghost" loading={revoke.isPending && revoke.variables === i.id} onClick={() => revoke.mutate(i.id)}>
              Revoke
            </Button>
          </li>
        ))}
      </ul>
      <ReassignMemberDialog member={reassigning} candidates={members.data?.members ?? []} onClose={() => setReassigning(null)} />
      {isAdmin && (
        <form
          className="mt-4 flex flex-wrap items-start gap-2"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (invite.isPending) return;
            if (!EMAIL_RE.test(email.trim())) return setEmailError("Enter an email address like teammate@company.com.");
            setEmailError(null);
            invite.mutate();
          }}
        >
          <div className="min-w-48 flex-1">
            <Field label="Invite by email" error={emailError ?? invite.error?.message}>
              {(p) => (
                <Input
                  {...p}
                  type="email"
                  inputMode="email"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (emailError) setEmailError(null);
                  }}
                  placeholder="teammate@company.com"
                />
              )}
            </Field>
          </div>
          <FieldAction>
            <Select aria-label="Role" className="w-32" value={role} onChange={(e) => setRole(e.target.value)}>
              <option value="member">Member</option>
              <option value="admin">Admin</option>
              <option value="viewer">Viewer</option>
            </Select>
            <Button type="submit" variant="primary" loading={invite.isPending} disabled={!email.trim()}>
              Invite
            </Button>
          </FieldAction>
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
  const toast = useToast();
  // Object definitions feed the sidebar, the field list and the report catalog.
  const refresh = () => invalidateConfig(qc, wid, "objects", "fields", "reports");
  const create = useMutation({
    mutationFn: () => api<ObjectDef>(`/w/${wid}/objects`, { body: { singular: singular.trim(), plural: plural.trim() || `${singular.trim()}s`, icon, links } }),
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
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/objects/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      setDeleting(null);
      refresh();
      // Its records disappear from related lists, search and reports too.
      invalidateRecords(qc, wid);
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
      {objects.isLoading && <SkeletonList rows={1} className="mb-4" />}
      {objects.error && <QueryError className="mb-4" error={objects.error} retry={() => objects.refetch()} title="Couldn't load custom objects" />}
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
                      disabled={toggle.isPending}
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
        className="grid grid-cols-1 gap-2 sm:grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-start"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (singular.trim() && !create.isPending) create.mutate();
        }}
      >
        <Field label="Icon">
          {(p) => (
            <Select {...p} value={icon} onChange={(e) => setIcon(e.target.value)} className="w-20">
              {ICONS.map((i) => (
                <option key={i} value={i}>
                  {i}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Name (one)" error={create.error?.message}>
          {(p) => <Input {...p} autoComplete="off" maxLength={40} value={singular} onChange={(e) => setSingular(e.target.value)} placeholder="Project" />}
        </Field>
        <Field label="Name (many)">
          {(p) => <Input {...p} autoComplete="off" maxLength={40} value={plural} onChange={(e) => setPlural(e.target.value)} placeholder={singular ? `${singular}s` : "Projects"} />}
        </Field>
        <FieldAction className="max-sm:pt-0">
          <Button type="submit" className="max-sm:w-full" loading={create.isPending} disabled={!singular.trim()}>
            Add object
          </Button>
        </FieldAction>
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

const FIELD_TYPES = [
  ["text", "Text"],
  ["number", "Number"],
  ["date", "Date"],
  ["select", "Dropdown"],
  ["checkbox", "Checkbox"],
  ["url", "Link (URL)"],
] as const;

function CustomFields() {
  const { wid } = useWorkspace();
  const fields = useFields(wid);
  const objects = useObjects(wid);
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [objectType, setObjectType] = useState<FieldDef["object_type"]>("deals");
  const scopeLabel = (t: string) => TYPE_LABEL[t]?.many ?? objects.data?.find((o) => o.id === t)?.plural;
  const [label, setLabel] = useState("");
  const [type, setType] = useState<FieldDef["type"]>("text");
  const [options, setOptions] = useState("");
  // Field definitions also shape the report catalog.
  const refresh = () => invalidateConfig(qc, wid, "fields", "reports");
  const create = useMutation({
    mutationFn: () =>
      api(`/w/${wid}/fields`, {
        body: {
          object_type: objectType,
          label: label.trim(),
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
      {fields.isLoading ? (
        <SkeletonList rows={2} className="mb-4" />
      ) : fields.error ? (
        <QueryError className="mb-4" error={fields.error} retry={() => fields.refetch()} title="Couldn't load custom fields" />
      ) : fields.data?.length ? (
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
                loading={remove.isPending && remove.variables === f.id}
                onClick={async () =>
                  (await confirm({ title: `Delete the "${f.label}" field?`, body: "Its values are removed from every record. This can't be undone.", action: "Delete field", danger: true })) && remove.mutate(f.id)
                }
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
        className="grid grid-cols-1 gap-2 sm:grid-cols-[repeat(3,minmax(0,1fr))_auto] sm:items-start"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (label.trim() && !create.isPending) create.mutate();
        }}
      >
        <Field label="Label" error={create.error?.message}>
          {(p) => <Input {...p} autoComplete="off" maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Lead source" />}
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
              {FIELD_TYPES.map(([t, name]) => (
                <option key={t} value={t}>
                  {name}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <FieldAction className="max-sm:pt-0">
          <Button type="submit" className="max-sm:w-full" loading={create.isPending} disabled={!label.trim() || (type === "select" && !options.trim())}>
            Add field
          </Button>
        </FieldAction>
        {type === "select" && (
          <div className="sm:col-span-4">
            <Field label="Options (comma-separated)">
              {(p) => <Input {...p} autoComplete="off" value={options} onChange={(e) => setOptions(e.target.value)} placeholder="Inbound, Referral, Outbound" />}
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
  const [fileError, setFileError] = useState<string | null>(null);
  const [parsing, setParsing] = useState(false);
  const picked = useRef(0);
  // Bumped to remount the file input, so the same file can be chosen again after an import.
  const [inputKey, setInputKey] = useState(0);
  const objects = useObjects(wid);
  const allFields = useFields(wid);
  type ImportField = { key: string; label: string; aliases: readonly string[] };
  /** The CRM fields a CSV column can map to, for people, companies or one custom object. */
  const fieldsFor = (t: string): readonly ImportField[] => {
    const oid = t.startsWith("records:") ? t.slice(8) : null;
    if (!oid) return IMPORT_FIELDS[t as "people" | "companies"];
    const def = objects.data?.find((o) => o.id === oid);
    return [
      { key: "name", label: "Name", aliases: ["name", "title", `${def?.singular.toLowerCase() ?? ""} name`] },
      ...(def?.link_companies ? [{ key: "company", label: "Company name", aliases: ["company", "company name", "organization", "account"] }] : []),
      ...(allFields.data ?? [])
        .filter((f) => f.object_type === oid)
        .map((f) => ({ key: `custom.${f.key}`, label: f.label, aliases: [f.label.toLowerCase(), f.key.replace(/_/g, " ")] })),
    ];
  };
  const objectId = type.startsWith("records:") ? type.slice(8) : null;
  const objectDef = objects.data?.find((o) => o.id === objectId);
  const fields = fieldsFor(type);
  const guess = (header: string[], t: string) => header.map((h) => guessField(h, fieldsFor(t) as unknown as { key: string; aliases: string[] }[]));
  const required = type === "people" ? "first_name" : "name";
  const many = objectDef?.plural.toLowerCase() ?? TYPE_LABEL[type]?.many.toLowerCase() ?? "records";

  const onFile = async (file: File | undefined) => {
    // Only the latest choice counts, even if an earlier, bigger file finishes parsing later.
    const pick = ++picked.current;
    setResult(null);
    setFileError(null);
    if (!file) return setRows(null);
    if (file.size > 5_000_000) {
      setRows(null);
      return setFileError("That file is over 5 MB. Split it into smaller files and import them one at a time.");
    }
    setParsing(true);
    try {
      const parsed = await parseCsvFile(file);
      if (pick !== picked.current) return;
      if (parsed.length < 2) {
        setRows(null);
        return setFileError("That file has no rows to import. It needs a header row and at least one more row.");
      }
      setRows(parsed);
      setMapping(guess(parsed[0] ?? [], type));
    } catch {
      if (pick !== picked.current) return;
      setRows(null);
      setFileError("Couldn't read that file. Check that it's a CSV and try again.");
    } finally {
      if (pick === picked.current) setParsing(false);
    }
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
      setInputKey((k) => k + 1);
      invalidateRecords(qc, wid);
      if (objectId) invalidateConfig(qc, wid, "objects");
    },
  });

  return (
    <Card title="Import from CSV">
      <div className="flex flex-wrap items-start gap-2">
        <Field label="Import">
          {(p) => (
            <Select
              {...p}
              className="w-40"
              value={type}
              onChange={(e) => {
                const t = e.target.value;
                setType(t);
                setResult(null);
                // The chosen file stays: only the column matching depends on the type.
                if (rows) setMapping(guess(rows[0] ?? [], t));
              }}
            >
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
        <div className="min-w-0 flex-1 sm:min-w-56">
          <Field label="CSV file" error={fileError ?? undefined} hint="Exports from HubSpot, Pipedrive, Salesforce and spreadsheets work.">
            {(p) => <Input key={inputKey} {...p} type="file" accept=".csv,text/csv" aria-busy={parsing || undefined} onChange={(e) => onFile(e.target.files?.[0])} className="py-1.5" />}
          </Field>
        </div>
      </div>
      {parsing && (
        <p role="status" className="mt-3 flex items-center gap-2 text-sm text-muted">
          <Spinner small /> Reading the file…
        </p>
      )}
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
          {run.error && (
            <p role="alert" className="text-sm text-danger">
              {run.error instanceof ApiError ? run.error.message : "The import stopped because the server couldn't be reached."} Rows before the failure may already be
              imported; running it again skips or matches those.
            </p>
          )}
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
      {jobs.isLoading && <SkeletonList rows={1} className="mt-3" />}
      {jobs.error && <QueryError className="mt-3" error={jobs.error} retry={() => jobs.refetch()} title="Couldn't load exports" />}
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
  const confirm = useConfirm();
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
      {backups.isLoading ? (
        <SkeletonList rows={1} />
      ) : backups.error ? (
        <QueryError error={backups.error} retry={() => backups.refetch()} title="Couldn't load backups" />
      ) : done.length === 0 ? (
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
                onClick={async () => (await confirm({ title: "Restore this backup?", body: "It's restored into a new workspace. Your live data isn't changed.", action: "Restore into a new workspace" })) && restore.mutate(b.id)}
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

const pad = (n: number) => String(n).padStart(2, "0");
/** Value for <input type="datetime-local"> (local time, minute precision). */
const toLocalInput = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
/** A datetime-local value as ISO 8601 with the browser's UTC offset at that moment, e.g. 2026-11-30T09:15:00-05:00. */
function toIsoWithOffset(local: string): string {
  const d = new Date(local);
  const off = -d.getTimezoneOffset();
  return `${toLocalInput(d)}:00${off >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}
const REWIND_DAYS = 30;

/** Owner-only: return the live workspace to an earlier moment (and undo that). */
function Rewind() {
  const { wid } = useWorkspace();
  const me = useMe();
  const qc = useQueryClient();
  const toast = useToast();
  const copy = useCopy();
  const workspaceName = me.data?.workspaces.find((w) => w.id === wid)?.name ?? "";
  const [when, setWhen] = useState("");
  const [invalid, setInvalid] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<{ kind: "rewind"; to: string } | { kind: "undo"; bookmark: string } | null>(null);
  const [bookmark, setBookmark] = useState<string | null>(null);
  const now = new Date();
  const earliest = new Date(now.getTime() - REWIND_DAYS * 86_400_000);

  const rewind = useMutation({
    mutationFn: (v: { kind: "rewind"; to: string } | { kind: "undo"; bookmark: string }) =>
      api<{ ok: true; undo_bookmark: string }>(`/w/${wid}/rewind`, {
        body: v.kind === "rewind" ? { to: v.to, confirm_name: workspaceName } : { bookmark: v.bookmark, confirm_name: workspaceName },
      }),
    onSuccess: (r, v) => {
      setConfirming(null);
      setWhen("");
      // Undoing an undo is possible too: the server hands back a bookmark for the state just left.
      setBookmark(r.undo_bookmark ?? null);
      // Every record, setting and list may have changed.
      qc.invalidateQueries({ queryKey: ["w", wid] });
      qc.invalidateQueries({ queryKey: ["me"] });
      toast({ message: v.kind === "rewind" ? "Workspace rewound" : "Rewind undone", tone: "info" });
    },
  });

  const start = () => {
    if (!when) return setInvalid("Choose the date and time to go back to.");
    const t = new Date(when).getTime();
    if (Number.isNaN(t)) return setInvalid("That isn't a valid date and time.");
    if (t > Date.now()) return setInvalid("Choose a time in the past.");
    if (t < Date.now() - REWIND_DAYS * 86_400_000) return setInvalid(`You can go back ${REWIND_DAYS} days at most.`);
    setInvalid(null);
    rewind.reset();
    setConfirming({ kind: "rewind", to: toIsoWithOffset(when) });
  };

  return (
    <Card title="Rewind workspace">
      <p className="mb-3 text-sm text-muted">
        Return this workspace to how it was at any moment in the last {REWIND_DAYS} days. This changes the <strong>live</strong> workspace for everyone:
        records, settings and anything else changed after that moment go back to how they were. Files and search entries created after that moment are not
        removed. You can undo a rewind afterwards.
      </p>
      <form
        className="flex flex-wrap items-start gap-2"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          start();
        }}
      >
        <Field label="Go back to" error={invalid ?? undefined} hint="In your local time.">
          {(p) => (
            <Input
              {...p}
              type="datetime-local"
              className="w-60"
              min={toLocalInput(earliest)}
              max={toLocalInput(now)}
              value={when}
              onChange={(e) => {
                setWhen(e.target.value);
                if (invalid) setInvalid(null);
              }}
            />
          )}
        </Field>
        <FieldAction>
          <Button type="submit" variant="danger">
            Rewind…
          </Button>
        </FieldAction>
      </form>
      {bookmark && (
        <div role="status" className="mt-4 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
          <p className="mb-2 font-medium">Rewound. Keep this undo bookmark if you might want to go back to how things were just before.</p>
          <div className="flex flex-wrap gap-2">
            <Input readOnly className="min-w-40 flex-1" value={bookmark} aria-label="Undo bookmark" onFocus={(e) => e.target.select()} />
            <Button onClick={() => copy(bookmark, "Bookmark copied")}>Copy</Button>
            <Button
              onClick={() => {
                rewind.reset();
                setConfirming({ kind: "undo", bookmark });
              }}
            >
              Undo rewind
            </Button>
          </div>
        </div>
      )}
      <TypeToConfirm
        open={!!confirming}
        onClose={() => setConfirming(null)}
        title={confirming?.kind === "undo" ? "Undo the rewind" : "Rewind workspace"}
        description={
          confirming?.kind === "undo" ? (
            <>Puts the live workspace back to how it was just before the rewind, for everyone.</>
          ) : (
            <>
              Returns the live workspace to <strong className="text-fg">{when ? new Date(when).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" }) : ""}</strong> for
              everyone. Changes made after that moment are rolled back; files and search entries created since then are not removed.
            </>
          )
        }
        phrase={workspaceName}
        action={confirming?.kind === "undo" ? "Undo rewind" : "Rewind workspace"}
        pending={rewind.isPending}
        error={rewind.error ? (rewind.error instanceof ApiError ? rewind.error.message : "Couldn't reach the server. Nothing was changed.") : undefined}
        onConfirm={() => confirming && rewind.mutate(confirming)}
      />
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
    onError: (e) => !/NotAllowedError|AbortError/.test(`${e.name} ${e.message}`) && toast({ message: e.message, tone: "error" }),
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
            <Button size="sm" variant="ghost" className="text-danger" loading={remove.isPending && remove.variables === p.id} onClick={async () => (await confirm({ title: `Remove "${p.name}"?`, body: "You won't be able to sign in with this passkey any more.", action: "Remove passkey", danger: true })) && remove.mutate(p.id)}>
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

const TRASH_TYPE_LABEL: Record<TrashItem["type"], string> = {
  people: "Person",
  companies: "Company",
  deals: "Deal",
  tasks: "Task",
  records: "Custom record",
};

function TrashCard() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const [filter, setFilter] = useState<"all" | TrashItem["type"]>("all");
  const key = ["w", wid, "trash"];
  const trash = useQuery({
    queryKey: key,
    queryFn: () => api<{ items: TrashItem[] }>(`/w/${wid}/trash`).then((r) => r.items),
  });
  const restore = useMutation({
    mutationFn: (item: TrashItem) => api(`/w/${wid}/${item.type}/${item.id}/restore`, { method: "POST" }),
    onSuccess: (_d, item) => {
      qc.invalidateQueries({ queryKey: key });
      invalidateRecords(qc, wid);
      if (item.type === "records") invalidateConfig(qc, wid, "objects");
      toast({ message: `Restored "${item.title}"`, tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const allItems = trash.data ?? [];
  const presentTypes = [...new Set(allItems.map((i) => i.type))];
  const visible = filter === "all" ? allItems : allItems.filter((i) => i.type === filter);

  return (
    <Card title="Recently deleted (Trash)">
      <p className="mb-3 text-sm text-muted">
        Soft-deleted people, companies, deals, tasks, and custom records stay here so you can recover them in one click.
      </p>
      {presentTypes.length > 1 && (
        <div className="mb-3 flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => setFilter("all")}
            className={cx(
              "h-7 rounded-full px-2.5 text-xs font-medium",
              filter === "all" ? "bg-accent-soft text-accent" : "border border-border bg-bg text-muted hover:text-fg",
            )}
          >
            All ({allItems.length})
          </button>
          {presentTypes.map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setFilter(t)}
              className={cx(
                "h-7 rounded-full px-2.5 text-xs font-medium",
                filter === t ? "bg-accent-soft text-accent" : "border border-border bg-bg text-muted hover:text-fg",
              )}
            >
              {TRASH_TYPE_LABEL[t]} ({allItems.filter((x) => x.type === t).length})
            </button>
          ))}
        </div>
      )}
      {trash.isLoading && <SkeletonList rows={3} />}
      {trash.error && <QueryError error={trash.error} retry={() => trash.refetch()} title="Couldn't load deleted records" />}
      {!trash.isLoading && !trash.error && visible.length === 0 && (
        <p className="text-sm text-muted">Trash is empty.</p>
      )}
      {visible.length > 0 && (
        <ul className="divide-y divide-border rounded-md border border-border">
          {visible.map((item) => (
            <li key={`${item.type}:${item.id}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge>{TRASH_TYPE_LABEL[item.type]}</Badge>
                  <span className="truncate font-medium">{item.title}</span>
                </div>
                <p className="mt-0.5 truncate text-xs text-muted">
                  {[item.subtitle, `Deleted ${relative(item.deleted_at)}`].filter(Boolean).join(" · ")}
                </p>
              </div>
              <Button
                size="sm"
                loading={restore.isPending && restore.variables?.id === item.id}
                onClick={() => restore.mutate(item)}
              >
                Restore
              </Button>
            </li>
          ))}
        </ul>
      )}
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
  const save = useMutation({
    mutationFn: () => api("/me", { method: "PATCH", body: { name: name.trim() } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["me"] });
      // Member lists (in every workspace) show this name.
      qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === "w" && q.queryKey[2] === "members" });
      toast({ message: "Saved", tone: "info" });
    },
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
