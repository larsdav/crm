import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import "../lib/zod-jitless";
import { renderEmailTemplate } from "../../shared/extras";
import { EditableField } from "../components/EditableField";
import { RecordPicker } from "../components/RecordForms";
import { useWorkspace } from "../components/Shell";
import { RecordTagsRow, type TagItem } from "../components/TagBadge";
import { Timeline } from "../components/Timeline";
import { CatchMeUp, CompanyWebsite, DealHealth, PublicRecords, Suggestions } from "../components/Intel";
import { Badge, Button, Card, cx, Dialog, EmptyState, Field, Input, openRowLink, QueryError, ROW_LINK, Select, Skeleton, SkeletonCard, Textarea, TypeToConfirm, useConfirm, useToast } from "../components/ui";
import { api, ApiError, type FieldDef, type Rec } from "../lib/api";
import { date, initials, money, personName, recordTitle, relative, TYPE_LABEL } from "../lib/format";
import { invalidateConfig, invalidateRecords, useFeatures, useFields, useMe, useMembers, useObjects, usePipelines } from "../lib/hooks";
import { type FullRecord, recordQuery } from "../lib/queries";
import { StageBadge } from "./Deals";
import { TaskRow } from "./Tasks";
import { formatPhone } from "../../shared/directory";
import { DealQuotes } from "./DealQuotes";

type RecordType = "people" | "companies" | "deals" | "records";
type Full = FullRecord;
const LINK_DEFAULT = { people: "person_id", companies: "company_id", deals: "deal_id" } as const;

export function RecordPage() {
  const { wid, type: rawType, id } = useParams({ from: "/w/$wid/$type/$id" });
  const type = (["people", "companies", "deals", "records"].includes(rawType) ? rawType : null) as RecordType | null;
  const { canEdit, openCreate, isAdmin } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const recQuery = recordQuery(wid, String(type), id);
  const key = recQuery.queryKey;
  const rec = useQuery({ ...recQuery, enabled: !!type });
  const fields = useFields(wid);
  const members = useMembers(wid);
  const objects = useObjects(wid);

  /** Save one field with optimistic concurrency; on conflict, reload and tell the user. */
  const save = useMutation({
    // Saves for one record run one after another, each sending the version the previous save
    // produced. Two quick edits therefore never conflict with each other.
    scope: { id: `record:${id}` },
    mutationFn: (patch: Record<string, unknown>) =>
      api<Full>(`/w/${wid}/${type}/${id}`, { method: "PATCH", body: patch, version: qc.getQueryData<Full>(key)?.version ?? rec.data?.version }),
    onSuccess: (data) => {
      qc.setQueryData(key, (old: Full | undefined) => ({ ...data, related: old?.related ?? data.related }));
      invalidateRecords(qc, wid);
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
    onError: (err) => toast({ message: err.message, tone: "error" }),
    onSuccess: () => {
      invalidateRecords(qc, wid);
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
            invalidateRecords(qc, wid);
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
        {type === "people" && canEdit && Boolean(r.email) && (
          <SendEmail
            key={id}
            wid={wid}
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
        {type === "deals" && canEdit && (() => {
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
          return <SendEmail key={id} wid={wid} dealId={id} recipients={recipients} />;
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
                      ✉
                    </a>
                  ) : undefined
                }
                disabled={!canEdit}
                onSave={set("email")}
              />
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
        {type === "people" && <PersonSequencesCard wid={wid} personId={id} hasEmail={Boolean(r.email)} canEdit={canEdit} />}
        {type === "deals" && <DealPlaybookCard wid={wid} dealId={id} stageId={String(r.stage_id ?? "")} canEdit={canEdit} />}
        {type === "deals" && <DealContactsCard wid={wid} dealId={id} items={r.related.contacts ?? []} canEdit={canEdit} />}
        {type === "deals" && <DealQuotes wid={wid} deal={r} items={r.related.quotes ?? []} />}
        <AttachmentsCard wid={wid} type={type} id={id} items={r.related.attachments ?? []} canEdit={canEdit} />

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

        {canEdit && (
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

interface DealPlaybookData {
  deal_id: string;
  stage_id: string;
  stage_name: string;
  guidance: string;
  items: { id: string; label: string; required: boolean; checked: boolean }[];
  completed: number;
  total: number;
}

function DealPlaybookCard({ wid, dealId, stageId, canEdit }: { wid: string; dealId: string; stageId: string; canEdit: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({
    queryKey: ["w", wid, "deal-playbook", dealId, stageId],
    queryFn: () => api<DealPlaybookData>(`/w/${wid}/deals/${dealId}/playbook`),
    enabled: Boolean(stageId),
  });
  const toggle = useMutation({
    mutationFn: ({ itemId, checked }: { itemId: string; checked: boolean }) =>
      api<DealPlaybookData>(`/w/${wid}/deals/${dealId}/playbook/toggle`, {
        body: { stage_id: q.data!.stage_id, item_id: itemId, checked },
      }),
    onSuccess: (updated) => qc.setQueryData(["w", wid, "deal-playbook", dealId, stageId], updated),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  if (!q.data || (!q.data.guidance && q.data.items.length === 0)) return null;

  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          <span>Stage playbook</span>
          {q.data.total > 0 && (
            <Badge tone={q.data.completed === q.data.total ? "success" : "neutral"}>
              {q.data.completed}/{q.data.total}
            </Badge>
          )}
        </span>
      }
    >
      {q.data.guidance && <p className="mb-3 whitespace-pre-line rounded-md bg-surface p-2.5 text-xs leading-relaxed text-muted">{q.data.guidance}</p>}
      {q.data.items.length > 0 && (
        <ul className="space-y-1.5">
          {q.data.items.map((it) => (
            <li key={it.id}>
              <label className="flex cursor-pointer items-start gap-2 rounded px-1 py-0.5 text-sm hover:bg-surface-2">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={it.checked}
                  disabled={!canEdit || toggle.isPending}
                  onChange={(e) => toggle.mutate({ itemId: it.id, checked: e.target.checked })}
                />
                <span className={it.checked ? "text-muted line-through" : ""}>
                  {it.label}
                  {it.required && !it.checked && <span className="ml-1 text-xs font-medium text-danger">*</span>}
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

const CONTACT_ROLES = ["Champion", "Decision Maker", "Technical", "Finance", "Influencer", "Legal"] as const;

function DealContactsCard({ wid, dealId, items, canEdit }: { wid: string; dealId: string; items: Rec[]; canEdit: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [personId, setPersonId] = useState<string | null>(null);
  const [role, setRole] = useState("Champion");

  const add = useMutation({
    mutationFn: () => api(`/w/${wid}/deals/${dealId}/contacts`, { body: { person_id: personId, role: role.trim() } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["w", wid, "deals", dealId] });
      setPersonId(null);
      setAdding(false);
      toast({ message: "Contact added to buying committee", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const remove = useMutation({
    mutationFn: (pid: string) => api(`/w/${wid}/deals/${dealId}/contacts/${pid}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["w", wid, "deals", dealId] }),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  return (
    <Card
      title={`Buying committee (${items.length})`}
      actions={canEdit && <Button size="sm" onClick={() => setAdding((v) => !v)}>{adding ? "Close" : "Add"}</Button>}
    >
      {adding && canEdit && (
        <div className="mb-3 space-y-2 rounded-md border border-border bg-surface p-2.5">
          <RecordPicker wid={wid} type="people" value={personId} onChange={setPersonId} />
          <div className="flex items-center gap-2">
            <Select aria-label="Buying role" className="h-8 flex-1 text-xs" value={role} onChange={(e) => setRole(e.target.value)}>
              {CONTACT_ROLES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </Select>
            <Button size="sm" variant="primary" disabled={!personId} loading={add.isPending} onClick={() => add.mutate()}>
              Save
            </Button>
          </div>
        </div>
      )}
      {items.length === 0 ? (
        <p className="text-sm text-muted">Add champions, technical evaluators, or finance approvers involved in this deal.</p>
      ) : (
        <ul className="space-y-2">
          {items.map((c) => (
            <li key={c.id} className="flex items-start justify-between gap-2 text-sm">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Link to="/w/$wid/$type/$id" params={{ wid, type: "people", id: c.id }} className="font-medium hover:underline">
                    {personName(c)}
                  </Link>
                  {Boolean(c.role) && <Badge>{String(c.role)}</Badge>}
                </div>
                {(Boolean(c.title) || Boolean(c.email)) && (
                  <p className="truncate text-xs text-muted">{[c.title, c.email].filter(Boolean).join(" · ")}</p>
                )}
              </div>
              {canEdit && (
                <button
                  type="button"
                  aria-label={`Remove ${personName(c)}`}
                  className="shrink-0 text-xs text-muted hover:text-danger"
                  onClick={() => remove.mutate(c.id)}
                >
                  ✕
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function PersonSequencesCard({ wid, personId, hasEmail, canEdit }: { wid: string; personId: string; hasEmail: boolean; canEdit: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [picking, setPicking] = useState(false);
  const [seqId, setSeqId] = useState("");
  const enrollKey = ["w", wid, "people", personId, "enrollments"];

  interface Enrollment {
    id: string;
    sequence_id: string;
    sequence_name: string;
    current_step: number;
    total_steps: number;
    next_step: { delay_days: number; subject: string } | null;
    next_run_at: number | null;
    status: "active" | "paused" | "replied" | "completed";
  }

  const enrollments = useQuery({
    queryKey: enrollKey,
    queryFn: () => api<{ items: Enrollment[] }>(`/w/${wid}/people/${personId}/enrollments`).then((r) => r.items),
  });
  const sequences = useQuery({
    queryKey: ["w", wid, "sequences"],
    queryFn: () => api<{ items: { id: string; name: string; enabled: boolean }[] }>(`/w/${wid}/sequences`).then((r) => r.items),
    enabled: picking,
  });

  const enroll = useMutation({
    mutationFn: () => api(`/w/${wid}/sequences/${seqId}/enroll`, { body: { person_id: personId } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: enrollKey });
      setPicking(false);
      setSeqId("");
      toast({ message: "Enrolled in sequence", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const sendNext = useMutation({
    mutationFn: (eid: string) => api(`/w/${wid}/sequences/enrollments/${eid}/send-next`, { method: "POST" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: enrollKey });
      invalidateRecords(qc, wid);
      toast({ message: "Sequence step sent and logged", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const toggleStatus = useMutation({
    mutationFn: ({ eid, status }: { eid: string; status: "active" | "paused" }) =>
      api(`/w/${wid}/sequences/enrollments/${eid}`, { method: "PATCH", body: { status } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: enrollKey }),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const tone = (s: Enrollment["status"]) => (s === "active" ? "accent" : s === "replied" || s === "completed" ? "success" : "neutral");

  return (
    <Card
      title="Sequences"
      actions={
        canEdit && hasEmail && (
          <Button size="sm" onClick={() => setPicking((v) => !v)}>
            {picking ? "Close" : "Enroll"}
          </Button>
        )
      }
    >
      {picking && canEdit && (
        <div className="mb-3 flex items-center gap-2">
          <Select aria-label="Choose sequence" className="h-8 flex-1 text-xs" value={seqId} onChange={(e) => setSeqId(e.target.value)}>
            <option value="">Choose a sequence…</option>
            {(sequences.data ?? [])
              .filter((s) => s.enabled)
              .map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
          </Select>
          <Button size="sm" variant="primary" disabled={!seqId} loading={enroll.isPending} onClick={() => enroll.mutate()}>
            Start
          </Button>
        </div>
      )}
      {!enrollments.data?.length ? (
        <p className="text-sm text-muted">
          {hasEmail
            ? "Enroll this contact in a multi-step follow-up sequence. Auto-pauses if they reply."
            : "Add an email address to enroll this contact in a follow-up sequence."}
        </p>
      ) : (
        <ul className="space-y-2.5 text-sm">
          {enrollments.data.map((e) => (
            <li key={e.id} className="rounded-md border border-border bg-surface p-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium">{e.sequence_name}</span>
                <Badge tone={tone(e.status)}>{e.status}</Badge>
              </div>
              <p className="mt-0.5 text-xs text-muted">
                Step {Math.min(e.current_step, e.total_steps)} of {e.total_steps}
                {e.status === "active" && e.next_step ? ` · Next: ${e.next_step.subject}` : ""}
              </p>
              {canEdit && (e.status === "active" || e.status === "paused") && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {e.status === "active" && e.next_step && (
                    <Button
                      size="sm"
                      variant="primary"
                      loading={sendNext.isPending && sendNext.variables === e.id}
                      onClick={() => sendNext.mutate(e.id)}
                    >
                      Send step {e.current_step + 1}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => toggleStatus.mutate({ eid: e.id, status: e.status === "active" ? "paused" : "active" })}
                  >
                    {e.status === "active" ? "Pause" : "Resume"}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function AttachmentsCard({ wid, type, id, items, canEdit }: { wid: string; type: RecordType; id: string; items: Rec[]; canEdit: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const usage = useQuery({
    queryKey: ["w", wid, "attachments-usage"],
    queryFn: () => api<{ used_bytes: number; quota_bytes: number; count: number }>(`/w/${wid}/attachments/usage`),
    staleTime: 60_000,
  });

  const upload = useMutation({
    mutationFn: async (file: File) => {
      if (file.size > 10 * 1024 * 1024) throw new Error("File exceeds the 10 MB limit");
      const form = new FormData();
      form.append("file", file);
      const res = await fetch(`/api/w/${wid}/${type}/${id}/attachments`, { method: "POST", body: form, credentials: "same-origin" });
      if (!res.ok) {
        const d = await res.json().catch(() => null);
        throw new Error(d?.detail ?? `Upload failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["w", wid, type, id] });
      qc.invalidateQueries({ queryKey: ["w", wid, "attachments-usage"] });
      toast({ message: "File attached", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const remove = useMutation({
    mutationFn: (aid: string) => api(`/w/${wid}/attachments/${aid}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["w", wid, type, id] });
      qc.invalidateQueries({ queryKey: ["w", wid, "attachments-usage"] });
      toast({ message: "File removed", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  return (
    <Card
      title={`Files (${items.length})`}
      actions={
        canEdit && (
          <>
            <input
              ref={inputRef}
              type="file"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) upload.mutate(file);
                e.target.value = "";
              }}
            />
            <Button size="sm" loading={upload.isPending} onClick={() => inputRef.current?.click()}>
              Upload
            </Button>
          </>
        )
      }
    >
      {items.length === 0 ? (
        <p className="text-sm text-muted">Attach proposals, contracts, or notes (up to 10 MB).</p>
      ) : (
        <ul className="space-y-2 text-sm">
          {items.map((a) => (
            <li key={a.id} className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <a href={`/api/w/${wid}/attachments/${a.id}`} className="block truncate font-medium text-accent hover:underline">
                  {String(a.filename)}
                </a>
                <p className="text-xs text-muted">{formatBytes(Number(a.size_bytes ?? 0))}</p>
              </div>
              {canEdit && (
                <button
                  type="button"
                  aria-label={`Delete ${a.filename}`}
                  className="shrink-0 text-xs text-muted hover:text-danger"
                  onClick={() => remove.mutate(a.id)}
                >
                  ✕
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {usage.data && (
        <p className="mt-3 text-[11px] text-muted">
          Workspace storage: {formatBytes(usage.data.used_bytes)} of {formatBytes(usage.data.quota_bytes)} used
        </p>
      )}
    </Card>
  );
}

interface EmailRecipient {
  id: string;
  email: string;
  name: string;
  firstName: string;
  lastName: string;
  companyName: string;
  role?: string;
}

/** Compose an email to a contact (from a Person or Deal page) and log it automatically. */
function SendEmail({
  wid,
  dealId,
  recipients,
}: {
  wid: string;
  dealId?: string;
  recipients: EmailRecipient[];
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const me = useMe();
  const features = useFeatures(wid);
  const [open, setOpen] = useState(false);
  const [selectedRecipientId, setSelectedRecipientId] = useState(recipients[0]?.id ?? "");
  const recipient = recipients.find((x) => x.id === selectedRecipientId) ?? recipients[0];
  const personId = recipient.id;
  const to = recipient.email;
  const firstName = recipient.firstName;
  const lastName = recipient.lastName;
  const companyName = recipient.companyName;

  const [subject, setSubject] = useState("");
  const greeting = `Hi${firstName ? ` ${firstName}` : ""},\n\n`;
  const [body, setBody] = useState(greeting);
  const [edited, setEdited] = useState(false);
  const [selectedTpl, setSelectedTpl] = useState("");
  useEffect(() => {
    if (!edited) setBody(greeting);
  }, [greeting, edited]);
  const emailSettings = useQuery({
    queryKey: ["w", wid, "email-settings"],
    queryFn: () => api<{ capture_replies: boolean }>(`/w/${wid}/email-settings`),
    enabled: open,
    staleTime: 60_000,
  });
  const templates = useQuery({
    queryKey: ["w", wid, "email-templates"],
    queryFn: () => api<{ items: { id: string; name: string; subject: string; body: string }[] }>(`/w/${wid}/email-templates`).then((r) => r.items),
    enabled: open,
    staleTime: 60_000,
  });
  const aiDraft = useMutation({
    mutationFn: () => api<{ subject: string; body: string }>(`/w/${wid}/people/${personId}/draft-followup`, { body: {} }),
    onSuccess: (d) => {
      setSubject(d.subject);
      setBody(d.body);
      setEdited(true);
      toast({ message: "Follow-up drafted", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const send = useMutation({
    mutationFn: () =>
      api(`/w/${wid}/emails`, {
        body: { person_id: personId, ...(dealId ? { deal_id: dealId } : {}), subject, body },
      }),
    onSuccess: () => {
      setOpen(false);
      setSubject("");
      setBody(greeting);
      setEdited(false);
      setSelectedTpl("");
      invalidateRecords(qc, wid);
      toast({ message: "Email sent and logged", tone: "info" });
    },
  });
  const applyTemplate = (tid: string) => {
    setSelectedTpl(tid);
    const tpl = templates.data?.find((t) => t.id === tid);
    if (!tpl) return;
    const vars = {
      first_name: firstName,
      last_name: lastName,
      company: companyName,
      sender_name: me.data?.user.name ?? me.data?.user.email ?? "",
    };
    setSubject(renderEmailTemplate(tpl.subject, vars));
    setBody(renderEmailTemplate(tpl.body, vars));
    setEdited(true);
  };
  const replyHint = emailSettings.data?.capture_replies
    ? "Sent as plain text. Customer replies are logged to their timeline and forwarded to your inbox."
    : "Sent as plain text. Replies go to your own inbox. BCC your workspace address on replies to log them.";
  return (
    <>
      <Button variant="primary" onClick={() => setOpen(true)}>
        ✉ Send email
      </Button>
      <Dialog open={open} onClose={() => setOpen(false)} title={recipients.length > 1 ? "Send email" : `Email ${to}`}>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!send.isPending && subject.trim() && body.trim()) send.mutate();
          }}
        >
          {recipients.length > 1 && (
            <Field label="To">
              {(p) => (
                <Select
                  {...p}
                  value={personId}
                  onChange={(e) => setSelectedRecipientId(e.target.value)}
                >
                  {recipients.map((rec) => (
                    <option key={rec.id} value={rec.id}>
                      {rec.name} ({rec.email}){rec.role ? ` · ${rec.role}` : ""}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {(templates.data?.length ?? 0) > 0 && (
              <Select
                aria-label="Apply email template"
                className="h-8 flex-1 text-xs"
                value={selectedTpl}
                onChange={(e) => applyTemplate(e.target.value)}
              >
                <option value="">Insert template…</option>
                {templates.data!.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </Select>
            )}
            {features.data?.ai && (
              <Button size="sm" type="button" loading={aiDraft.isPending} onClick={() => aiDraft.mutate()}>
                ✦ Draft with AI
              </Button>
            )}
          </div>
          <Field label="Subject">{(p) => <Input {...p} autoFocus autoComplete="off" maxLength={200} value={subject} onChange={(e) => setSubject(e.target.value)} />}</Field>
          <Field label="Message" hint={replyHint}>
            {(p) => (
              <Textarea
                {...p}
                className="min-h-48"
                value={body}
                onChange={(e) => {
                  setEdited(true);
                  setBody(e.target.value);
                }}
              />
            )}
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
      invalidateRecords(qc, wid);
      toast({ message: `Erased. ${r.activities_deleted} private items deleted, ${r.activities_redacted} shared items redacted.`, tone: "info" });
    },
  });
  return (
    <Card title="Privacy">
      <p className="mb-3 text-xs text-muted">For data access and deletion requests (GDPR, CCPA).</p>
      <div className="flex flex-wrap gap-2">
        <a href={`/api/w/${wid}/people/${id}/privacy-export`} download className="inline-flex h-8 items-center rounded-md border border-border bg-surface px-2.5 text-xs font-medium hover:bg-surface-2">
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
