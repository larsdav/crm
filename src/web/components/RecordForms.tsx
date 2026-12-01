import { MoneyInput } from "./MoneyInput";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { api, ApiError, type Page, type Rec } from "../lib/api";
import { fromDateInput, personName, TYPE_LABEL } from "../lib/format";
import { invalidateConfig, invalidateRecords, useDebounced, useMembers, useObjects, usePipelines } from "../lib/hooks";
import { Button, cx, Dialog, Field, Input, Select, Textarea, useToast } from "./ui";

export type CreateType = "people" | "companies" | "deals" | "tasks" | "records";

/** Search-as-you-type picker for linking a record (company, person). */
export function RecordPicker({
  wid,
  type,
  value,
  onChange,
  id,
  describedBy,
  invalid,
}: {
  wid: string;
  type: "people" | "companies" | "deals";
  value: string | null;
  onChange: (id: string | null) => void;
  id?: string;
  describedBy?: string;
  invalid?: boolean;
}) {
  const [q, setQ] = useState("");
  // One request once typing pauses, not one per keystroke.
  const dq = useDebounced(q.trim(), 250);
  const results = useQuery({
    queryKey: ["w", wid, type, "picker", dq],
    queryFn: ({ signal }) => api<Page<Rec>>(`/w/${wid}/${type}?limit=20&sort=name_asc${dq ? `&q=${encodeURIComponent(dq)}` : ""}`, { signal }),
    placeholderData: (prev) => prev,
  });
  const selected = useQuery({
    queryKey: ["w", wid, type, value],
    queryFn: ({ signal }) => api<Rec>(`/w/${wid}/${type}/${value}`, { signal }),
    enabled: !!value,
  });
  const label = (r: Rec) => (type === "people" ? personName(r) : String(r.name));
  const one = TYPE_LABEL[type].one.toLowerCase();
  return (
    <div className="space-y-1">
      <Input
        id={id}
        type="search"
        aria-label={id ? undefined : `Search ${TYPE_LABEL[type].many.toLowerCase()}`}
        autoComplete="off"
        placeholder={`Search ${TYPE_LABEL[type].many.toLowerCase()}…`}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        // Enter here narrows the list; it must never submit the form this picker sits in.
        onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
      />
      <Select
        aria-label={`Select ${one}`}
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value || null)}
      >
        <option value="">— None —</option>
        {selected.data && !results.data?.items.some((r) => r.id === value) && <option value={selected.data.id}>{label(selected.data)}</option>}
        {results.data?.items.map((r) => (
          <option key={r.id} value={r.id}>
            {label(r)}
          </option>
        ))}
      </Select>
      {results.error && (
        <p role="alert" className="text-xs text-danger">
          Couldn't search {TYPE_LABEL[type].many.toLowerCase()}: {results.error.message}
        </p>
      )}
    </div>
  );
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const FIELD_LABELS: Record<string, string> = {
  first_name: "First name", last_name: "Last name", email: "Email", title: "Job title", company_id: "Company", person_id: "Primary contact",
  deal_id: "Deal", name: "Name", domain: "Domain", industry: "Industry", amount_minor: "Amount", close_date: "Expected close",
  stage_id: "Stage", pipeline_id: "Pipeline", due_at: "Due", assignee_id: "Assignee", notes: "Notes", object_id: "Record type",
};
/** Which error keys each form can show next to a field; anything else goes in the summary line. */
const SHOWN: Record<CreateType, string[]> = {
  people: ["first_name", "last_name", "email", "title", "company_id"],
  companies: ["name", "domain", "industry"],
  deals: ["name", "amount_minor", "close_date", "stage_id", "company_id", "person_id"],
  records: ["name", "company_id", "person_id", "deal_id"],
  tasks: ["title", "due_at"],
};

/** Server validation messages are written for API clients; say the same thing in form language. */
function friendly(message: string): string {
  if (/received undefined|received null|required/i.test(message)) return "This field is required.";
  if (/too small.*>=? ?1 char|at least 1 char/i.test(message)) return "This field is required.";
  if (/^invalid input/i.test(message)) return "That value isn't valid.";
  return message;
}

/** Checks done in the browser before anything is sent. Keys match the server's error paths. */
function validate(type: CreateType, v: Record<string, unknown>): Record<string, string> {
  const e: Record<string, string> = {};
  const text = (k: string) => (typeof v[k] === "string" ? (v[k] as string).trim() : "");
  if (type === "people") {
    if (!text("first_name")) e.first_name = "Enter a first name.";
    if (text("email") && !EMAIL_RE.test(text("email"))) e.email = "Enter an email address like name@company.com.";
  }
  if (type === "companies") {
    if (!text("name")) e.name = "Enter the company's name.";
    if (text("domain") && !/^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(text("domain").replace(/^https?:\/\//i, "").replace(/\/.*$/, ""))) e.domain = "Enter a domain like acme.com.";
  }
  if (type === "deals") {
    if (!text("name")) e.name = "Give the deal a name.";
    if (text("amount") && !(Number.isFinite(Number(text("amount"))) && Number(text("amount")) >= 0)) e.amount_minor = "Enter an amount of 0 or more.";
  }
  if (type === "records" && !text("name")) e.name = "Enter a name.";
  if (type === "tasks" && !text("title")) e.title = "Say what needs doing.";
  return e;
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
  // Contacts are other people's details: the browser's own-profile autofill is never right here.
  const text = (k: string) => ({
    value: (values[k] as string) ?? "",
    autoComplete: "off",
    onChange: (e: { target: { value: string } }) => set(k)(e.target.value),
  });

  const create = useMutation({
    mutationFn: () => {
      // Trim text and leave out blanks, so "" never reaches the API as a value.
      const body: Record<string, unknown> = Object.fromEntries(
        Object.entries(values)
          .map(([k, v]) => [k, typeof v === "string" ? v.trim() : v] as const)
          .filter(([k, v]) => v !== "" || k === "amount" || k === "due"),
      );
      if (type === "companies" && typeof body.domain === "string") body.domain = body.domain.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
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
      invalidateRecords(qc, wid);
      // The sidebar and settings show how many records each custom object has.
      if (type === "records") invalidateConfig(qc, wid, "objects");
      // Other types open the new record, which is confirmation enough.
      if (type === "tasks") toast({ message: "Task created", tone: "info" });
      onCreated(type, r.id);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.errors?.length) {
        const byPath = Object.fromEntries(err.errors.map((e) => [e.path, friendly(e.message)]));
        // Errors for something this form doesn't show a field for still have to be visible.
        const rest = err.errors.filter((e) => !SHOWN[type].includes(e.path)).map((e) => `${FIELD_LABELS[e.path] ?? e.path}: ${friendly(e.message)}`);
        setErrors(rest.length ? { ...byPath, _: rest.join(" ") } : byPath);
      } else setErrors({ _: err instanceof ApiError ? err.message : "Couldn't save. Check your connection and try again." });
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (create.isPending) return;
    const problems = validate(type, values);
    setErrors(problems);
    if (Object.keys(problems).length) {
      // Put the cursor on the first field that needs fixing.
      requestAnimationFrame(() => (e.target as HTMLFormElement).querySelector<HTMLElement>("[aria-invalid=true]")?.focus());
      return;
    }
    create.mutate();
  };
  const pipeline = pipelines.data?.find((p) => p.id === values.pipeline_id) ?? pipelines.data?.[0];

  return (
    <Dialog open={!!state} onClose={onClose} title={`New ${(objectDef?.singular ?? TYPE_LABEL[type].one).toLowerCase()}`}>
      {type !== "records" && (
        <div role="tablist" aria-label="Record type" className="mb-3 flex gap-1 rounded-md border border-border bg-surface p-0.5">
          {(["people", "companies", "deals", "tasks"] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={type === t}
              onClick={() => {
                if (type !== t) {
                  setType(t);
                  setValues({});
                  setErrors({});
                }
              }}
              className={cx(
                "flex-1 rounded px-2 py-1 text-xs font-medium transition-colors",
                type === t ? "bg-accent-soft text-accent" : "text-muted hover:text-fg",
              )}
            >
              {TYPE_LABEL[t].one}
            </button>
          ))}
        </div>
      )}
      <form onSubmit={submit} className="space-y-3" noValidate autoComplete="off">
        {type === "people" && (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="First name" error={errors.first_name}>
                {(p) => <Input {...p} autoFocus required {...text("first_name")} />}
              </Field>
              <Field label="Last name" error={errors.last_name}>
                {(p) => <Input {...p} {...text("last_name")} />}
              </Field>
            </div>
            <Field label="Email" error={errors.email}>
              {(p) => <Input {...p} type="email" inputMode="email" autoCapitalize="none" spellCheck={false} {...text("email")} />}
            </Field>
            <Field label="Job title" error={errors.title}>
              {(p) => <Input {...p} {...text("title")} />}
            </Field>
            <Field label="Company" error={errors.company_id}>
              {(p) => <RecordPicker id={p.id} describedBy={p["aria-describedby"]} invalid={p["aria-invalid"]} wid={wid} type="companies" value={(values.company_id as string) ?? null} onChange={set("company_id")} />}
            </Field>
          </>
        )}
        {type === "companies" && (
          <>
            <Field label="Name" error={errors.name}>
              {(p) => <Input {...p} autoFocus required {...text("name")} />}
            </Field>
            <Field label="Domain" error={errors.domain} hint="Used to match emails to this company">
              {(p) => <Input {...p} placeholder="acme.com" inputMode="url" autoCapitalize="none" spellCheck={false} {...text("domain")} />}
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
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Amount" error={errors.amount_minor}>
                {(p) => <MoneyInput {...p} currency="USD" value={(values.amount as string) ?? ""} onValueChange={set("amount")} />}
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
              {(p) => <RecordPicker id={p.id} describedBy={p["aria-describedby"]} invalid={p["aria-invalid"]} wid={wid} type="companies" value={(values.company_id as string) ?? null} onChange={set("company_id")} />}
            </Field>
            <Field label="Primary contact" error={errors.person_id}>
              {(p) => <RecordPicker id={p.id} describedBy={p["aria-describedby"]} invalid={p["aria-invalid"]} wid={wid} type="people" value={(values.person_id as string) ?? null} onChange={set("person_id")} />}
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
                {(p) => <RecordPicker id={p.id} describedBy={p["aria-describedby"]} invalid={p["aria-invalid"]} wid={wid} type="companies" value={(values.company_id as string) ?? null} onChange={set("company_id")} />}
              </Field>
            )}
            {!!objectDef?.link_people && (
              <Field label="Person" error={errors.person_id}>
                {(p) => <RecordPicker id={p.id} describedBy={p["aria-describedby"]} invalid={p["aria-invalid"]} wid={wid} type="people" value={(values.person_id as string) ?? null} onChange={set("person_id")} />}
              </Field>
            )}
            {!!objectDef?.link_deals && (
              <Field label="Deal" error={errors.deal_id}>
                {(p) => <RecordPicker id={p.id} describedBy={p["aria-describedby"]} invalid={p["aria-invalid"]} wid={wid} type="deals" value={(values.deal_id as string) ?? null} onChange={set("deal_id")} />}
              </Field>
            )}
          </>
        )}
        {type === "tasks" && (
          <>
            <Field label="Task" error={errors.title}>
              {(p) => <Input {...p} autoFocus required placeholder="Follow up on proposal" {...text("title")} />}
            </Field>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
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
            <Field label="Repeat">
              {(p) => (
                <Select {...p} value={(values.recurrence as string) ?? ""} onChange={(e) => set("recurrence")(e.target.value || null)}>
                  <option value="">Does not repeat</option>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                  <option value="biweekly">Every 2 weeks</option>
                  <option value="monthly">Monthly</option>
                </Select>
              )}
            </Field>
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
