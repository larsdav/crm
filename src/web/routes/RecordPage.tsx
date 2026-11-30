import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useState } from "react";
import { EditableField } from "../components/EditableField";
import { RecordPicker } from "../components/RecordForms";
import { useWorkspace } from "../components/Shell";
import { Timeline } from "../components/Timeline";
import { CatchMeUp, CompanyWebsite, DealHealth, Suggestions } from "../components/Intel";
import { Button, Card, Dialog, EmptyState, Field, Input, Skeleton, Textarea, TypeToConfirm, useToast } from "../components/ui";
import { api, ApiError, type FieldDef, type Rec } from "../lib/api";
import { date, initials, money, personName, recordTitle, relative, TYPE_LABEL } from "../lib/format";
import { useFields, useMembers, useObjects, usePipelines } from "../lib/hooks";
import { StageBadge } from "./Deals";
import { TaskRow } from "./Tasks";
import { formatPhone } from "../../shared/directory";
import { DealQuotes } from "./Quote";

type RecordType = "people" | "companies" | "deals" | "records";
type Full = Rec & { related: { people?: Rec[]; deals?: Rec[]; tasks?: Rec[]; records?: Rec[]; quotes?: Rec[] } };
const LINK_DEFAULT = { people: "person_id", companies: "company_id", deals: "deal_id" } as const;

export function RecordPage() {
  const { wid, type: rawType, id } = useParams({ from: "/w/$wid/$type/$id" });
  const type = (["people", "companies", "deals", "records"].includes(rawType) ? rawType : null) as RecordType | null;
  const { canEdit, openCreate, isAdmin } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const key = ["w", wid, type, id];
  const rec = useQuery({ queryKey: key, queryFn: () => api<Full>(`/w/${wid}/${type}/${id}`), enabled: !!type });
  const fields = useFields(wid);
  const members = useMembers(wid);
  const objects = useObjects(wid);

  /** Save one field with optimistic concurrency; on conflict, reload and tell the user. */
  const save = useMutation({
    mutationFn: (patch: Record<string, unknown>) => api<Full>(`/w/${wid}/${type}/${id}`, { method: "PATCH", body: patch, version: rec.data?.version }),
    onSuccess: (data) => {
      qc.setQueryData(key, (old: Full | undefined) => ({ ...data, related: old?.related ?? data.related }));
      qc.invalidateQueries({ queryKey: ["w", wid] });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409) qc.invalidateQueries({ queryKey: key });
      toast({ message: err.message, tone: "error" });
    },
  });
  const set = (field: string) => (v: unknown) => save.mutateAsync({ [field]: v });
  const setCustom = (k: string) => (v: unknown) => save.mutateAsync({ custom: { [k]: v } });

  const remove = useMutation({
    mutationFn: () => api(`/w/${wid}/${type}/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["w", wid] });
      if (type === "records") navigate({ to: "/w/$wid/o/$oid", params: { wid, oid: String(rec.data?.object_id) } });
      else navigate({ to: type === "deals" ? "/w/$wid/deals" : type === "people" ? "/w/$wid/people" : "/w/$wid/companies", params: { wid } });
      toast({
        message: `${type === "records" ? String(rec.data?.object_singular) : TYPE_LABEL[type!].one} deleted`,
        tone: "info",
        action: {
          label: "Undo",
          onClick: async () => {
            await api(`/w/${wid}/${type}/${id}/restore`, { method: "POST" });
            qc.invalidateQueries({ queryKey: ["w", wid] });
            navigate({ to: "/w/$wid/$type/$id", params: { wid, type: type!, id } });
          },
        },
      });
    },
  });

  if (!type) return <EmptyState title="Unknown record type" />;
  if (rec.isLoading) return <Skeleton className="m-6 h-96" />;
  if (rec.error || !rec.data) return <div className="p-6"><EmptyState title="Record not found">{rec.error?.message}</EmptyState></div>;
  const r = rec.data;
  const title = recordTitle(type, r);
  const ownerOptions = members.data?.members.map((m) => ({ value: m.id, label: m.name ?? m.email })) ?? [];
  const ownerName = ownerOptions.find((o) => o.value === r.owner_id)?.label;
  const def = type === "records" ? objects.data?.find((o) => o.id === r.object_id) : undefined;
  const typeLabel = type === "records" ? String(r.object_singular) : TYPE_LABEL[type].one;
  const fieldScope = type === "records" ? String(r.object_id) : type;
  /** Custom-object records linked to this person/company/deal, grouped by object type. */
  const linkedObjects =
    type === "records"
      ? []
      : (objects.data ?? [])
          .filter((o) => (type === "people" ? o.link_people : type === "companies" ? o.link_companies : o.link_deals))
          .map((o) => ({ def: o, items: (r.related.records ?? []).filter((x) => x.object_id === o.id) }));

  return (
    <div className="mx-auto grid max-w-6xl gap-6 p-4 md:p-8 lg:grid-cols-[360px_1fr]">
      <div className="space-y-4">
        <header className="flex items-start gap-3">
          <div aria-hidden className="flex size-11 shrink-0 items-center justify-center rounded-full bg-accent-soft font-semibold text-accent">
            {initials(title)}
          </div>
          <div className="min-w-0">
            <p className="text-xs text-muted">
              {type === "records" ? (
                <Link to="/w/$wid/o/$oid" params={{ wid, oid: String(r.object_id) }} className="hover:underline">
                  {typeLabel}
                </Link>
              ) : (
                typeLabel
              )}
            </p>
            <h1 className="break-words text-xl font-semibold">{title}</h1>
            {type === "deals" && <StageBadge kind={r.stage_kind as string} name={r.stage_name as string} />}
          </div>
        </header>
        {type === "people" && canEdit && Boolean(r.email) && <SendEmail wid={wid} personId={id} to={String(r.email)} firstName={String(r.first_name)} />}

        {type === "deals" && <DealHealth deal={r} />}
        <Card title="Details">
          {type === "people" && (
            <>
              <EditableField label="First name" value={r.first_name as string} disabled={!canEdit} onSave={set("first_name")} />
              <EditableField label="Last name" value={r.last_name as string} disabled={!canEdit} onSave={set("last_name")} />
              <EditableField
                label="Email"
                kind="email"
                value={r.email as string}
                display={<a className="text-accent hover:underline" href={`mailto:${r.email}`} onClick={(e) => e.stopPropagation()}>{String(r.email)}</a>}
                disabled={!canEdit}
                onSave={set("email")}
              />
              <EditableField label="Phone" value={r.phone as string} disabled={!canEdit} onSave={set("phone")} />
              <EditableField label="Title" value={r.title as string} disabled={!canEdit} onSave={set("title")} />
              <EditableField label="LinkedIn" kind="url" value={r.linkedin_url as string} disabled={!canEdit} onSave={set("linkedin_url")} />
              <LinkField label="Company" wid={wid} type="companies" id={r.company_id as string} name={r.company_name as string} canEdit={canEdit} onSave={set("company_id")} />
            </>
          )}
          {type === "companies" && (
            <>
              <EditableField label="Name" value={r.name as string} disabled={!canEdit} onSave={set("name")} />
              <EditableField label="Domain" value={r.domain as string} disabled={!canEdit} onSave={set("domain")} />
              <EditableField label="Industry" value={r.industry as string} disabled={!canEdit} onSave={set("industry")} />
              <EditableField label="Size" value={r.size as string} disabled={!canEdit} onSave={set("size")} />
              <EditableField
                label="Phone"
                value={r.phone as string}
                display={r.phone ? <a className="text-accent hover:underline" href={`tel:${r.phone}`} onClick={(e) => e.stopPropagation()}>{formatPhone(String(r.phone))}</a> : undefined}
                disabled={!canEdit}
                onSave={set("phone")}
              />
              <EditableField label="Street" value={r.street as string} disabled={!canEdit} onSave={set("street")} />
              <EditableField label="City" value={r.city as string} disabled={!canEdit} onSave={set("city")} />
              <EditableField label="State" value={r.state as string} disabled={!canEdit} onSave={set("state")} />
              <EditableField label="ZIP" value={r.postal_code as string} disabled={!canEdit} onSave={set("postal_code")} />
              <EditableField label="About" kind="textarea" value={r.description as string} disabled={!canEdit} onSave={set("description")} />
            </>
          )}
          {type === "deals" && <DealFields r={r} wid={wid} canEdit={canEdit} set={set} />}
          {type === "records" && (
            <>
              <EditableField label="Name" value={r.name as string} disabled={!canEdit} onSave={set("name")} />
              {(!!def?.link_companies || !!r.company_id) && (
                <LinkField label="Company" wid={wid} type="companies" id={r.company_id as string} name={r.company_name as string} canEdit={canEdit && !!def?.link_companies} onSave={set("company_id")} />
              )}
              {(!!def?.link_people || !!r.person_id) && (
                <LinkField label="Person" wid={wid} type="people" id={r.person_id as string} name={r.person_name as string} canEdit={canEdit && !!def?.link_people} onSave={set("person_id")} />
              )}
              {(!!def?.link_deals || !!r.deal_id) && (
                <LinkField label="Deal" wid={wid} type="deals" id={r.deal_id as string} name={r.deal_name as string} canEdit={canEdit && !!def?.link_deals} onSave={set("deal_id")} />
              )}
            </>
          )}
          <EditableField label="Owner" kind="select" value={r.owner_id as string} display={ownerName} options={ownerOptions} disabled={!canEdit} onSave={set("owner_id")} />
          {fields.data
            ?.filter((f) => f.object_type === fieldScope)
            .map((f) => <CustomField key={f.id} def={f} value={r.custom?.[f.key]} disabled={!canEdit} onSave={setCustom(f.key)} />)}
          <p className="mt-3 text-xs text-muted">
            Created {relative(r.created_at)} · Updated {relative(r.updated_at)}
          </p>
        </Card>

        {type === "companies" && <CompanyWebsite company={r} />}
        {type === "deals" && <DealQuotes wid={wid} deal={r} items={r.related.quotes ?? []} />}

        {r.related.people && (
          <RelatedList title="People" wid={wid} type="people" items={r.related.people} label={(p) => personName(p)} sub={(p) => (p.title as string) ?? ""}
            onAdd={canEdit ? () => openCreate("people", { company_id: id }) : undefined} />
        )}
        {r.related.deals && (
          <RelatedList title="Deals" wid={wid} type="deals" items={r.related.deals} label={(d) => String(d.name)}
            sub={(d) => `${d.stage_name} · ${money(d.amount_minor as number, d.currency as string, true)}`}
            onAdd={canEdit ? () => openCreate("deals", type === "companies" ? { company_id: id } : { person_id: id, company_id: r.company_id }) : undefined} />
        )}

        {linkedObjects.map(({ def: o, items }) => (
          <RelatedList
            key={o.id}
            title={o.plural}
            wid={wid}
            type="records"
            items={items}
            label={(x) => String(x.name)}
            sub={() => ""}
            onAdd={canEdit ? () => openCreate("records", { object_id: o.id, [LINK_DEFAULT[type as "people"]]: id }) : undefined}
          />
        ))}

        <Card
          title="Tasks"
          actions={canEdit && <Button size="sm" onClick={() => openCreate("tasks", { related_type: type, related_id: id })}>Add</Button>}
        >
          {r.related.tasks?.length ? (
            <ul className="-mx-4 -my-4 divide-y divide-border">
              {r.related.tasks.map((t) => <TaskRow key={t.id} task={t} wid={wid} />)}
            </ul>
          ) : (
            <p className="text-sm text-muted">No tasks.</p>
          )}
        </Card>

        {canEdit && (
          <Button variant="ghost" className="text-danger" onClick={() => remove.mutate()} loading={remove.isPending}>
            Delete {typeLabel.toLowerCase()}
          </Button>
        )}
        {type === "people" && isAdmin && <PrivacyActions wid={wid} id={id} name={title} />}
      </div>

      <div className="min-w-0 space-y-4">
        {type !== "records" && <CatchMeUp type={type} id={id} />}
        {type !== "records" && <Suggestions type={type} id={id} />}
        <Timeline type={type} id={id} />
      </div>
    </div>
  );
}

function DealFields({ r, wid, canEdit, set }: { r: Rec; wid: string; canEdit: boolean; set: (f: string) => (v: unknown) => Promise<unknown> }) {
  const pipelines = usePipelines(wid);
  const pipeline = pipelines.data?.find((p) => p.id === r.pipeline_id);
  return (
    <>
      <EditableField label="Name" value={r.name as string} disabled={!canEdit} onSave={set("name")} />
      <EditableField
        label="Stage"
        kind="select"
        value={r.stage_id as string}
        display={String(r.stage_name)}
        options={pipeline?.stages.map((s) => ({ value: s.id, label: s.name })) ?? []}
        disabled={!canEdit}
        onSave={(v) => (v ? set("stage_id")(v) : Promise.resolve())}
      />
      <EditableField label="Amount" kind="money" value={r.amount_minor as number} display={money(r.amount_minor as number, r.currency as string)} disabled={!canEdit} onSave={set("amount_minor")} />
      <EditableField
        label="Currency"
        kind="select"
        value={r.currency as string}
        options={["USD", "EUR", "GBP", "CAD", "AUD", "JPY", "INR", "BRL", "CHF", "SEK"].map((c) => ({ value: c, label: c }))}
        disabled={!canEdit}
        onSave={(v) => (v ? set("currency")(v) : Promise.resolve())}
      />
      <EditableField label="Close date" kind="date" value={r.close_date as string} display={date(r.close_date as string)} disabled={!canEdit} onSave={set("close_date")} />
      <LinkField label="Company" wid={wid} type="companies" id={r.company_id as string} name={r.company_name as string} canEdit={canEdit} onSave={set("company_id")} />
      <LinkField label="Contact" wid={wid} type="people" id={r.person_id as string} name={r.person_name as string} canEdit={canEdit} onSave={set("person_id")} />
    </>
  );
}

function LinkField({
  label, wid, type, id, name, canEdit, onSave,
}: { label: string; wid: string; type: "people" | "companies" | "deals"; id: string | null; name: string | null; canEdit: boolean; onSave: (v: string | null) => Promise<unknown> }) {
  return (
    <details className="group py-1.5 text-sm">
      <summary className="grid cursor-pointer grid-cols-[110px_1fr] gap-2 list-none">
        <span className="pt-1 text-muted">{label}</span>
        <span className="rounded-md px-2 py-1 hover:bg-surface-2">
          {id ? (
            <Link to="/w/$wid/$type/$id" params={{ wid, type, id }} className="text-accent hover:underline" onClick={(e) => e.stopPropagation()}>
              {name ?? "View"}
            </Link>
          ) : (
            <span className="text-muted">{canEdit ? "Add…" : "—"}</span>
          )}
        </span>
      </summary>
      {canEdit && (
        <div className="mt-2 pl-[118px]">
          <RecordPicker wid={wid} type={type} value={id} onChange={(v) => onSave(v)} />
        </div>
      )}
    </details>
  );
}

function CustomField({ def, value, disabled, onSave }: { def: FieldDef; value: unknown; disabled: boolean; onSave: (v: unknown) => Promise<unknown> }) {
  const kind = def.type === "select" ? "select" : def.type === "checkbox" ? "checkbox" : def.type;
  return (
    <EditableField
      label={def.label}
      kind={kind}
      value={value as string | number | boolean | null}
      display={def.type === "date" ? date(value as string) : undefined}
      options={def.options.map((o) => ({ value: o, label: o }))}
      disabled={disabled}
      onSave={onSave}
    />
  );
}

function RelatedList({
  title, wid, type, items, label, sub, onAdd,
}: { title: string; wid: string; type: string; items: Rec[]; label: (r: Rec) => string; sub: (r: Rec) => string; onAdd?: () => void }) {
  return (
    <Card title={`${title} (${items.length})`} actions={onAdd && <Button size="sm" onClick={onAdd}>Add</Button>}>
      {items.length === 0 ? (
        <p className="text-sm text-muted">None yet.</p>
      ) : (
        <ul className="space-y-2">
          {items.map((x) => (
            <li key={x.id} className="text-sm">
              <Link to="/w/$wid/$type/$id" params={{ wid, type, id: x.id }} className="font-medium hover:underline">
                {label(x)}
              </Link>
              <p className="truncate text-xs text-muted">{sub(x)}</p>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function SendEmail({ wid, personId, to, firstName }: { wid: string; personId: string; to: string; firstName: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState(`Hi ${firstName},\n\n`);
  const send = useMutation({
    mutationFn: () => api(`/w/${wid}/emails`, { body: { person_id: personId, subject, body } }),
    onSuccess: () => {
      setOpen(false);
      setSubject("");
      setBody(`Hi ${firstName},\n\n`);
      qc.invalidateQueries({ queryKey: ["w", wid] });
      toast({ message: "Email sent and logged", tone: "info" });
    },
  });
  return (
    <>
      <Button variant="primary" onClick={() => setOpen(true)}>
        ✉ Send email
      </Button>
      <Dialog open={open} onClose={() => setOpen(false)} title={`Email ${to}`}>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            send.mutate();
          }}
        >
          <Field label="Subject">{(p) => <Input {...p} autoFocus value={subject} onChange={(e) => setSubject(e.target.value)} />}</Field>
          <Field label="Message" hint="Sent as plain text. Replies go to your own inbox. BCC your workspace address on replies to log them.">
            {(p) => <Textarea {...p} className="min-h-48" value={body} onChange={(e) => setBody(e.target.value)} />}
          </Field>
          {send.error && <p role="alert" className="text-sm text-danger">{send.error.message}</p>}
          <div className="flex justify-end gap-2">
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" loading={send.isPending} disabled={!subject.trim() || !body.trim()}>
              Send
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}

/** GDPR/CCPA tools for a person: export their data, or erase them permanently. */
function PrivacyActions({ wid, id, name }: { wid: string; id: string; name: string }) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const erase = useMutation({
    mutationFn: () => api<{ activities_deleted: number; activities_redacted: number }>(`/w/${wid}/people/${id}/erase`, { method: "POST" }),
    onSuccess: async (r) => {
      // Leave the page first so nothing refetches the erased record.
      await navigate({ to: "/w/$wid/people", params: { wid } });
      qc.removeQueries({ queryKey: ["w", wid, "people", id] });
      qc.removeQueries({ queryKey: ["w", wid, "timeline", "people", id] });
      qc.invalidateQueries({ queryKey: ["w", wid] });
      toast({ message: `Erased. ${r.activities_deleted} private items deleted, ${r.activities_redacted} shared items redacted.`, tone: "info" });
    },
  });
  return (
    <Card title="Privacy">
      <p className="mb-3 text-xs text-muted">For data access and deletion requests (GDPR, CCPA).</p>
      <div className="flex flex-wrap gap-2">
        <a href={`/api/w/${wid}/people/${id}/privacy-export`} download className="inline-flex h-7 items-center rounded-md border border-border bg-surface px-2.5 text-xs font-medium hover:bg-surface-2">
          Export their data
        </a>
        <Button size="sm" variant="ghost" className="text-danger" onClick={() => setOpen(true)}>
          Erase permanently…
        </Button>
      </div>
      <TypeToConfirm
        open={open}
        onClose={() => setOpen(false)}
        title="Erase this person permanently"
        description={
          <>
            Deletes this person, their tasks, and every email or note that involves only them. Shared emails are kept for the other people but their
            name and address are removed. This can't be undone. Copies in backups expire within 30 days.
          </>
        }
        phrase={name}
        action="Erase permanently"
        pending={erase.isPending}
        error={erase.error?.message}
        onConfirm={() => erase.mutate()}
      />
    </Card>
  );
}
