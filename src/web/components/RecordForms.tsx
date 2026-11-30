import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { api, ApiError, type Page, type Rec } from "../lib/api";
import { fromDateInput, personName, TYPE_LABEL } from "../lib/format";
import { useMembers, useObjects, usePipelines, invalidateWorkspace } from "../lib/hooks";
import { Button, Dialog, Field, Input, Select, Textarea, useToast } from "./ui";

export type CreateType = "people" | "companies" | "deals" | "tasks" | "records";

/** Search-as-you-type picker for linking a record (company, person). */
export function RecordPicker({
  wid,
  type,
  value,
  onChange,
  id,
}: {
  wid: string;
  type: "people" | "companies" | "deals";
  value: string | null;
  onChange: (id: string | null) => void;
  id?: string;
}) {
  const [q, setQ] = useState("");
  const results = useQuery({
    queryKey: ["w", wid, type, "picker", q],
    queryFn: () => api<Page<Rec>>(`/w/${wid}/${type}?limit=20&sort=name_asc${q ? `&q=${encodeURIComponent(q)}` : ""}`),
    placeholderData: (prev) => prev,
  });
  const selected = useQuery({
    queryKey: ["w", wid, type, value],
    queryFn: () => api<Rec>(`/w/${wid}/${type}/${value}`),
    enabled: !!value,
  });
  const label = (r: Rec) => (type === "people" ? personName(r) : String(r.name));
  return (
    <div className="space-y-1">
      <Input id={id} type="search" placeholder={`Search ${TYPE_LABEL[type].many.toLowerCase()}…`} value={q} onChange={(e) => setQ(e.target.value)} />
      <Select aria-label={`Select ${TYPE_LABEL[type].one.toLowerCase()}`} value={value ?? ""} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">— None —</option>
        {selected.data && !results.data?.items.some((r) => r.id === value) && <option value={selected.data.id}>{label(selected.data)}</option>}
        {results.data?.items.map((r) => (
          <option key={r.id} value={r.id}>
            {label(r)}
          </option>
        ))}
      </Select>
    </div>
  );
}

export function CreateDialog({
  wid,
  state,
  onClose,
  onCreated,
}: {
  wid: string;
  state: { type: CreateType; defaults?: Record<string, unknown> } | null;
  onClose: () => void;
  onCreated: (type: CreateType, id: string) => void;
}) {
  const [type, setType] = useState<CreateType>("people");
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const qc = useQueryClient();
  const toast = useToast();
  const pipelines = usePipelines(wid);
  const members = useMembers(wid);
  const objects = useObjects(wid);
  const objectDef = type === "records" ? objects.data?.find((o) => o.id === values.object_id) : undefined;

  useEffect(() => {
    if (state) {
      setType(state.type);
      setValues(state.defaults ?? {});
      setErrors({});
    }
  }, [state]);

  const set = (k: string) => (v: unknown) => setValues((s) => ({ ...s, [k]: v }));
  const text = (k: string) => ({
    value: (values[k] as string) ?? "",
    onChange: (e: { target: { value: string } }) => set(k)(e.target.value),
  });

  const create = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = { ...values };
      if (type === "deals" && typeof body.amount === "string") {
        body.amount_minor = body.amount ? Math.round(parseFloat(body.amount) * 100) : null;
        delete body.amount;
      }
      if (type === "tasks" && typeof body.due === "string") {
        body.due_at = fromDateInput(body.due);
        delete body.due;
      }
      return api<Rec>(`/w/${wid}/${type}`, { body });
    },
    onSuccess: (r) => {
      invalidateWorkspace(qc, wid);
      // Other types open the new record, which is confirmation enough.
      if (type === "tasks") toast({ message: "Task created", tone: "info" });
      onCreated(type, r.id);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.errors) {
        setErrors(Object.fromEntries(err.errors.map((e) => [e.path, e.message])));
      } else setErrors({ _: err.message });
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate();
  };
  const pipeline = pipelines.data?.find((p) => p.id === values.pipeline_id) ?? pipelines.data?.[0];

  return (
    <Dialog open={!!state} onClose={onClose} title={`New ${(objectDef?.singular ?? TYPE_LABEL[type].one).toLowerCase()}`}>
      <form onSubmit={submit} className="space-y-3" noValidate>
        {type === "people" && (
          <>
            <div className="grid grid-cols-2 gap-3">
              <Field label="First name" error={errors.first_name}>
                {(p) => <Input {...p} autoFocus required {...text("first_name")} />}
              </Field>
              <Field label="Last name" error={errors.last_name}>
                {(p) => <Input {...p} {...text("last_name")} />}
              </Field>
            </div>
            <Field label="Email" error={errors.email}>
              {(p) => <Input {...p} type="email" {...text("email")} />}
            </Field>
            <Field label="Job title" error={errors.title}>
              {(p) => <Input {...p} {...text("title")} />}
            </Field>
            <Field label="Company" error={errors.company_id}>
              {(p) => <RecordPicker id={p.id} wid={wid} type="companies" value={(values.company_id as string) ?? null} onChange={set("company_id")} />}
            </Field>
          </>
        )}
        {type === "companies" && (
          <>
            <Field label="Name" error={errors.name}>
              {(p) => <Input {...p} autoFocus required {...text("name")} />}
            </Field>
            <Field label="Domain" error={errors.domain} hint="Used to match emails to this company">
              {(p) => <Input {...p} placeholder="acme.com" {...text("domain")} />}
            </Field>
            <Field label="Industry" error={errors.industry}>
              {(p) => <Input {...p} {...text("industry")} />}
            </Field>
          </>
        )}
        {type === "deals" && (
          <>
            <Field label="Deal name" error={errors.name}>
              {(p) => <Input {...p} autoFocus required {...text("name")} />}
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Amount" error={errors.amount_minor}>
                {(p) => <Input {...p} type="number" min="0" step="0.01" inputMode="decimal" {...text("amount")} />}
              </Field>
              <Field label="Expected close" error={errors.close_date}>
                {(p) => <Input {...p} type="date" {...text("close_date")} />}
              </Field>
            </div>
            {pipelines.data && pipelines.data.length > 1 && (
              <Field label="Pipeline">
                {(p) => (
                  <Select {...p} value={pipeline?.id} onChange={(e) => setValues((s) => ({ ...s, pipeline_id: e.target.value, stage_id: undefined }))}>
                    {pipelines.data!.map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            )}
            <Field label="Stage" error={errors.stage_id}>
              {(p) => (
                <Select {...p} value={(values.stage_id as string) ?? pipeline?.stages[0]?.id ?? ""} onChange={(e) => set("stage_id")(e.target.value)}>
                  {pipeline?.stages.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Company" error={errors.company_id}>
              {(p) => <RecordPicker id={p.id} wid={wid} type="companies" value={(values.company_id as string) ?? null} onChange={set("company_id")} />}
            </Field>
            <Field label="Primary contact" error={errors.person_id}>
              {(p) => <RecordPicker id={p.id} wid={wid} type="people" value={(values.person_id as string) ?? null} onChange={set("person_id")} />}
            </Field>
          </>
        )}
        {type === "records" && (
          <>
            <Field label="Name" error={errors.name}>
              {(p) => <Input {...p} autoFocus required {...text("name")} />}
            </Field>
            {!!objectDef?.link_companies && (
              <Field label="Company" error={errors.company_id}>
                {(p) => <RecordPicker id={p.id} wid={wid} type="companies" value={(values.company_id as string) ?? null} onChange={set("company_id")} />}
              </Field>
            )}
            {!!objectDef?.link_people && (
              <Field label="Person" error={errors.person_id}>
                {(p) => <RecordPicker id={p.id} wid={wid} type="people" value={(values.person_id as string) ?? null} onChange={set("person_id")} />}
              </Field>
            )}
            {!!objectDef?.link_deals && (
              <Field label="Deal" error={errors.deal_id}>
                {(p) => <RecordPicker id={p.id} wid={wid} type="deals" value={(values.deal_id as string) ?? null} onChange={set("deal_id")} />}
              </Field>
            )}
          </>
        )}
        {type === "tasks" && (
          <>
            <Field label="Task" error={errors.title}>
              {(p) => <Input {...p} autoFocus required placeholder="Follow up on proposal" {...text("title")} />}
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Due" error={errors.due_at}>
                {(p) => <Input {...p} type="date" {...text("due")} />}
              </Field>
              <Field label="Assignee">
                {(p) => (
                  <Select {...p} {...text("assignee_id")}>
                    <option value="">Unassigned</option>
                    {members.data?.members.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name ?? m.email}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            </div>
            <Field label="Notes">{(p) => <Textarea {...p} {...text("notes")} />}</Field>
          </>
        )}
        {errors._ && (
          <p role="alert" className="text-sm text-danger">
            {errors._}
          </p>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={create.isPending}>
            Create
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
