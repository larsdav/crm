import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useDocumentTitle } from "../lib/title";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useState } from "react";
import { formatPhone } from "../../shared/directory";
import { EditableField } from "../components/EditableField";
import { IconMail } from "../components/Icons";
import { CatchMeUp, CompanyWebsite, DealHealth, PublicRecords, Suggestions } from "../components/Intel";
import { RecordPicker } from "../components/RecordForms";
import {
  AttachmentsCard,
  DealContactsCard,
  DealPlaybookCard,
  PersonSequencesCard,
  PrivacyActions,
  type RecordType,
} from "../components/record/RecordSidebarCards";
import { type EmailRecipient, SendEmailDialog } from "../components/record/SendEmailDialog";
import { useWorkspace } from "../components/Shell";
import { RecordTagsRow, type TagItem } from "../components/TagBadge";
import { Timeline } from "../components/Timeline";
import { Button, Card, cx, EmptyState, openRowLink, QueryError, ROW_LINK, Skeleton, SkeletonCard, useConfirm, useToast } from "../components/ui";
import { api, ApiError, type FieldDef, type Rec } from "../lib/api";
import { date, initials, money, personName, recordTitle, relative, TYPE_LABEL } from "../lib/format";
import { invalidateConfig, invalidateRecords, useCan, useFields, useMembers, useObjects, usePipelines } from "../lib/hooks";
import { OFFLINE_MUTATIONS, type PatchRecordVars } from "../lib/offlineMutations";
import { type FullRecord, recordQuery } from "../lib/queries";
import { DealQuotes } from "./DealQuotes";
import { StageBadge } from "../components/StageBadge";
import { TaskRow } from "../components/TaskRow";

type Full = FullRecord;
const LINK_DEFAULT = { people: "person_id", companies: "company_id", deals: "deal_id" } as const;

/**
 * Keyed by record: the router reuses the component when only the id changes, which carried one
 * record's state (an AI summary, a search box, a timeline filter, an open picker) onto the next.
 */
export function RecordPage() {
  const { type, id } = useParams({ from: "/w/$wid/$type/$id" });
  return <RecordPageBody key={`${type}:${id}`} />;
}

function RecordPageBody() {
  const { wid, type: rawType, id } = useParams({ from: "/w/$wid/$type/$id" });
  const type = (["people", "companies", "deals", "records"].includes(rawType) ? rawType : null) as RecordType | null;
  const { canEdit, openCreate, isAdmin, role } = useWorkspace();
  const canDelete = useCan(wid, role, "delete") && canEdit;
  const canSend = useCan(wid, role, "send_email") && canEdit;
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const recQuery = recordQuery(wid, String(type), id);
  const key = recQuery.queryKey;
  const rec = useQuery({ ...recQuery, enabled: !!type });
  useDocumentTitle(type && rec.data ? recordTitle(type, rec.data) : null);
  const fields = useFields(wid);
  const members = useMembers(wid);
  const objects = useObjects(wid);

  /** Save one field with optimistic concurrency; on conflict, reload and tell the user. */
  const save = useMutation({
    // Saves for one record run one after another, each sending the version the previous save
    // produced. Two quick edits therefore never conflict with each other.
    scope: { id: `record:${id}` },
    // Keyed so an edit made offline is still sent after a reload (see lib/offlineMutations).
    mutationKey: OFFLINE_MUTATIONS.patchRecord,
    mutationFn: ({ patch }: PatchRecordVars) =>
      api<Full>(`/w/${wid}/${type}/${id}`, { method: "PATCH", body: patch, version: qc.getQueryData<Full>(key)?.version ?? rec.data?.version }),
    onSuccess: (data) => {
      qc.setQueryData(key, (old: Full | undefined) => ({ ...data, related: data.related ?? old?.related }));
      invalidateRecords(qc, wid, type ?? undefined);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409) qc.invalidateQueries({ queryKey: key });
      toast({ message: err.message, tone: "error" });
    },
  });
  const set = (field: string) => (v: unknown) => save.mutateAsync({ wid, type: String(type), id, patch: { [field]: v } });
  const setCustom = (k: string) => (v: unknown) => save.mutateAsync({ wid, type: String(type), id, patch: { custom: { [k]: v } } });

  const remove = useMutation({
    mutationFn: () => api(`/w/${wid}/${type}/${id}`, { method: "DELETE" }),
    onError: (err) => toast({ message: err.message, tone: "error" }),
    onSuccess: () => {
      invalidateRecords(qc, wid, type ?? undefined);
      if (type === "records") invalidateConfig(qc, wid, "objects");
      if (type === "records") navigate({ to: "/w/$wid/o/$oid", params: { wid, oid: String(rec.data?.object_id) } });
      else navigate({ to: type === "deals" ? "/w/$wid/deals" : type === "people" ? "/w/$wid/people" : "/w/$wid/companies", params: { wid } });
      toast({
        message: `${type === "records" ? String(rec.data?.object_singular) : TYPE_LABEL[type!].one} deleted`,
        tone: "info",
        action: {
          label: "Undo",
          onClick: async () => {
            try {
              await api(`/w/${wid}/${type}/${id}/restore`, { method: "POST" });
            } catch (e) {
              toast({ message: e instanceof Error ? `Couldn't undo: ${e.message}` : "Couldn't undo", tone: "error" });
              return;
            }
            invalidateRecords(qc, wid, type ?? undefined);
            if (type === "records") invalidateConfig(qc, wid, "objects");
            navigate({ to: "/w/$wid/$type/$id", params: { wid, type: type!, id } });
          },
        },
      });
    },
  });

  if (!type) return <EmptyState title="Unknown record type" />;
  if (rec.isLoading) return <RecordSkeleton />;
  if (rec.error && !rec.data) {
    // "Not found" only when the server says so; anything else is a failure you can retry.
    return rec.error instanceof ApiError && rec.error.status === 404 ? (
      <div className="p-6"><EmptyState title="Record not found">It may have been deleted, or the link is wrong.</EmptyState></div>
    ) : (
      <QueryError className="m-6" error={rec.error} retry={() => rec.refetch()} title="Couldn't load this record" />
    );
  }
  if (!rec.data) return <RecordSkeleton />;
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
    <div className="mx-auto grid max-w-6xl grid-cols-1 gap-6 p-4 md:p-8 lg:grid-cols-[360px_minmax(0,1fr)]">
      <div className="min-w-0 space-y-4">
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
        {type === "people" && canSend && Boolean(r.email) && (
          <SendEmailDialog
            key={id}
            wid={wid}
            recordType="people"
            recordId={id}
            attachments={r.related.attachments ?? []}
            recipients={[
              {
                id,
                email: String(r.email),
                name: personName(r),
                firstName: r.first_name ? String(r.first_name) : "",
                lastName: r.last_name ? String(r.last_name) : "",
                companyName: r.company_name ? String(r.company_name) : "",
              },
            ]}
          />
        )}
        {type === "deals" && canSend && (() => {
          const seen = new Set<string>();
          const recipients: EmailRecipient[] = [];
          if (r.person_id && r.person_email) {
            const pid = String(r.person_id);
            seen.add(pid);
            recipients.push({
              id: pid,
              email: String(r.person_email),
              name: String(r.person_name ?? r.person_email),
              firstName: r.person_first_name ? String(r.person_first_name) : "",
              lastName: r.person_last_name ? String(r.person_last_name) : "",
              companyName: r.company_name ? String(r.company_name) : "",
              role: "Primary contact",
            });
          }
          for (const c of r.related.contacts ?? []) {
            if (!c.email || seen.has(c.id)) continue;
            seen.add(c.id);
            recipients.push({
              id: c.id,
              email: String(c.email),
              name: personName(c),
              firstName: c.first_name ? String(c.first_name) : "",
              lastName: c.last_name ? String(c.last_name) : "",
              companyName: c.company_name ? String(c.company_name) : (r.company_name ? String(r.company_name) : ""),
              role: c.role ? String(c.role) : undefined,
            });
          }
          if (recipients.length === 0) return null;
          return (
            <SendEmailDialog
              key={id}
              wid={wid}
              recordType="deals"
              recordId={id}
              dealId={id}
              attachments={r.related.attachments ?? []}
              recipients={recipients}
            />
          );
        })()}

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
                action={
                  r.email ? (
                    <a
                      className="flex size-8 shrink-0 items-center justify-center rounded-md text-accent hover:bg-surface-2"
                      href={`mailto:${encodeURIComponent(String(r.email)).replace(/%40/g, "@")}`}
                      aria-label={`Open your mail app to email ${r.email}`}
                      title="Open in your mail app"
                    >
                      <IconMail size={15} />
                    </a>
                  ) : undefined
                }
                disabled={!canEdit}
                onSave={set("email")}
              />
              {Boolean(r.email_blocked) && (
                <p role="status" className="mb-1 ml-[118px] rounded-md bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-900 dark:text-amber-200">
                  {r.email_blocked === "bounced"
                    ? "Emails to this address bounce (or were reported as spam), so sequences are paused. Check the address."
                    : "Unsubscribed from sequence emails."}
                </p>
              )}
              <EditableField label="Phone" kind="tel" value={r.phone as string} disabled={!canEdit} onSave={set("phone")} />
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
          {(type === "people" || type === "companies" || type === "deals") && (
            <RecordTagsRow wid={wid} type={type} recordId={id} tags={(r.tags as TagItem[] | undefined) ?? []} canEdit={canEdit} />
          )}
          {fields.data
            ?.filter((f) => f.object_type === fieldScope)
            .map((f) => <CustomField key={f.id} def={f} value={r.custom?.[f.key]} disabled={!canEdit} onSave={setCustom(f.key)} />)}
          <p className="mt-3 text-xs text-muted">
            Created {relative(r.created_at)} · Updated {relative(r.updated_at)}
          </p>
        </Card>

        {type === "companies" && <CompanyWebsite company={r} />}
        {type === "companies" && <PublicRecords company={r} />}
        {type === "people" && <PersonSequencesCard wid={wid} personId={id} hasEmail={Boolean(r.email)} canEdit={canSend} />}
        {type === "deals" && <DealPlaybookCard wid={wid} dealId={id} stageId={String(r.stage_id ?? "")} canEdit={canEdit} />}
        {type === "deals" && <DealContactsCard wid={wid} dealId={id} items={r.related.contacts ?? []} canEdit={canEdit} />}
        {type === "deals" && <DealQuotes wid={wid} deal={r} items={r.related.quotes ?? []} />}
        <AttachmentsCard wid={wid} type={type} id={id} items={r.related.attachments ?? []} canEdit={canEdit} canDelete={canDelete} />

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
              {r.related.tasks.map((t) => (
                <TaskRow key={t.id} task={t} wid={wid} currentRecord={{ type, id }} />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted">No tasks.</p>
          )}
        </Card>

        {canDelete && (
          // Asks first; the toast that follows still offers Undo.
          <Button
            variant="ghost"
            className="text-danger"
            loading={remove.isPending}
            onClick={async () =>
              (await confirm({
                title: `Delete ${title}?`,
                body: `The ${typeLabel.toLowerCase()} is removed for everyone in the workspace. You can undo this for a few seconds afterwards.`,
                action: `Delete ${typeLabel.toLowerCase()}`,
                danger: true,
              })) && remove.mutate()
            }
          >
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
      <EditableField label="Amount" kind="money" currency={(r.currency as string) || "USD"} value={r.amount_minor as number} display={money(r.amount_minor as number, r.currency as string)} disabled={!canEdit} onSave={set("amount_minor")} />
      <EditableField
        label="Currency"
        kind="select"
        value={r.currency as string}
        options={["USD", "EUR", "GBP", "CAD", "AUD", "JPY", "INR", "BRL", "CHF", "SEK"].map((c) => ({ value: c, label: c }))}
        disabled={!canEdit}
        onSave={(v) => (v ? set("currency")(v) : Promise.resolve())}
      />
      <EditableField label="Close date" kind="date" value={r.close_date as string} display={date(r.close_date as string)} disabled={!canEdit} onSave={set("close_date")} />
      {(r.stage_kind === "lost" || Boolean(r.lost_reason)) && (
        <EditableField label="Lost reason" value={r.lost_reason as string} disabled={!canEdit} onSave={set("lost_reason")} />
      )}
      <LinkField label="Company" wid={wid} type="companies" id={r.company_id as string} name={r.company_name as string} canEdit={canEdit} onSave={set("company_id")} />
      <LinkField label="Contact" wid={wid} type="people" id={r.person_id as string} name={r.person_name as string} canEdit={canEdit} onSave={set("person_id")} />
    </>
  );
}

function LinkField({
  label, wid, type, id, name, canEdit, onSave,
}: { label: string; wid: string; type: "people" | "companies" | "deals"; id: string | null; name: string | null; canEdit: boolean; onSave: (v: string | null) => Promise<unknown> }) {
  // The picker (and its two queries) only exists while it's open.
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const change = async (v: string | null) => {
    setSaving(true);
    try {
      await onSave(v);
      setOpen(false);
    } catch {
      // The save mutation already showed the error; keep the picker open to try again.
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="py-1.5 text-sm">
      <div className="grid grid-cols-[100px_minmax(0,1fr)] items-start gap-2 sm:grid-cols-[110px_minmax(0,1fr)]">
        <span className="pt-[6px] text-muted">{label}</span>
        <div className="flex min-w-0 items-start gap-1">
          <span className={`min-h-8 min-w-0 flex-1 break-words border border-transparent px-2.5 py-[5px] ${saving ? "opacity-50" : ""}`}>
            {id ? (
              <Link to="/w/$wid/$type/$id" params={{ wid, type, id }} className="text-accent hover:underline">
                {name ?? "View"}
              </Link>
            ) : (
              <span className="text-muted">—</span>
            )}
          </span>
          {canEdit && (
            <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
              {open ? "Done" : id ? "Change" : "Add"}
              <span className="sr-only"> {label.toLowerCase()}</span>
            </Button>
          )}
        </div>
      </div>
      {open && canEdit && (
        <div className="mt-2 sm:pl-[118px]">
          <RecordPicker wid={wid} type={type} value={id} onChange={change} />
        </div>
      )}
    </div>
  );
}

/** Same two columns, header, cards and composer as the loaded page. */
function RecordSkeleton() {
  return (
    <div aria-busy data-skeleton className="mx-auto grid max-w-6xl grid-cols-1 gap-6 p-4 md:p-8 lg:grid-cols-[360px_minmax(0,1fr)]">
      <div className="min-w-0 space-y-4">
        <div className="flex items-start gap-3">
          <Skeleton className="size-11 shrink-0 rounded-full" />
          <div className="flex-1 space-y-2 pt-1">
            <Skeleton className="h-3 w-16" />
            <Skeleton className="h-6 w-48" />
          </div>
        </div>
        <SkeletonCard lines={7} />
        <SkeletonCard lines={2} />
        <SkeletonCard lines={2} />
      </div>
      <div className="min-w-0 space-y-4">
        <Skeleton className="h-36 rounded-[var(--radius-card)]" />
        <Skeleton className="h-28 rounded-[var(--radius-card)]" />
        <Skeleton className="h-28 rounded-[var(--radius-card)]" />
      </div>
    </div>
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
            <li key={x.id} onClick={openRowLink} className={cx("rounded text-sm hover:bg-surface-2/50", ROW_LINK)}>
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
