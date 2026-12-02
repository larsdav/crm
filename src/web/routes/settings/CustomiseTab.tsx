import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { useWorkspace } from "../../components/Shell";
import { Badge, Button, Card, Field, FieldAction, Input, QueryError, Select, SkeletonList, TypeToConfirm, useConfirm, useToast } from "../../components/ui";
import { api, type FieldDef, type ObjectDef } from "../../lib/api";
import { TYPE_LABEL } from "../../lib/format";
import { invalidateConfig, invalidateRecords, useFields, useObjects } from "../../lib/hooks";
import { Automations } from "../Automation";
import { EmailTemplatesCard, SequencesCard } from "../ExtrasSettings";
import { LeadRoutingCard, StagePlaybooksCard } from "../GrowthSettingsCards";
import { ProductsCard, QuoteSettingsCard } from "../QuoteSettings";
import { PipelineEditorCard, TagsManagerCard } from "../WorkspaceSettingsCards";

export function CustomiseTab() {
  const { isAdmin, canEdit } = useWorkspace();
  return (
    <>
      {isAdmin && <PipelineEditorCard />}
      {isAdmin && <StagePlaybooksCard />}
      {isAdmin && <LeadRoutingCard />}
      {canEdit && <TagsManagerCard />}
      {isAdmin && <CustomObjects />}
      {isAdmin && <CustomFields />}
      <EmailTemplatesCard />
      {canEdit && <SequencesCard />}
      {canEdit && <Automations />}
      {isAdmin && <QuoteSettingsCard />}
      {isAdmin && <ProductsCard />}
    </>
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
