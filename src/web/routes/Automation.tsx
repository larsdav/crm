import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, Field, FieldAction, Input, QueryError, Select, SkeletonList, Textarea, useConfirm, useCopy, useToast } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { personName, relative } from "../lib/format";
import { invalidateRecords, useMembers, useObjects, usePipelines } from "../lib/hooks";

// ------------------------------------------------------------------ API keys

export function ApiKeys() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const copy = useCopy();
  const keys = useQuery({
    queryKey: ["w", wid, "api-keys"],
    queryFn: () => api<{ items: { id: string; name: string; prefix: string; role: string; created_at: number; last_used_at: number | null }[] }>(`/w/${wid}/api-keys`),
  });
  const [name, setName] = useState("");
  const [role, setRole] = useState("member");
  const [shown, setShown] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => api<{ key: string }>(`/w/${wid}/api-keys`, { body: { name: name.trim(), role } }),
    onSuccess: (r) => {
      setShown(r.key);
      setName("");
      qc.invalidateQueries({ queryKey: ["w", wid, "api-keys"] });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/api-keys/${id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["w", wid, "api-keys"] }),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  return (
    <Card title="API keys">
      <p className="mb-3 text-sm text-muted">
        Use the REST API from scripts, Zapier or Make. Send <code className="rounded bg-surface-2 px-1">Authorization: Bearer &lt;key&gt;</code>.{" "}
        <a className="text-accent underline" href="/api/openapi.json" target="_blank" rel="noreferrer">
          API reference (OpenAPI)
        </a>
        . Workspace ID: <code className="rounded bg-surface-2 px-1">{wid}</code>
      </p>
      <details className="mb-3 text-sm">
        <summary className="cursor-pointer font-medium">Connect Claude or another AI agent (MCP)</summary>
        <div className="mt-2 space-y-2 text-muted">
          <p>Add a remote MCP server in your AI client with this URL and an API key as a Bearer token. Read-only keys only get read-only tools.</p>
          <Input readOnly aria-label="MCP server URL" value={`${location.origin}/api/w/${wid}/mcp`} onFocus={(e) => e.target.select()} />
          <p>Tools: search, get records with health and timeline, pipeline overview, and (read & write keys) log notes, create tasks, people and companies, and update deals.</p>
        </div>
      </details>
      {shown && (
        <div role="status" className="mb-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
          <p className="mb-2 font-medium">Copy this key now. You won't see it again.</p>
          <div className="flex gap-2">
            <Input readOnly value={shown} aria-label="New API key" onFocus={(e) => e.target.select()} />
            <Button onClick={() => copy(shown, "Key copied")}>Copy</Button>
            {/* The key leaves the page (and memory) as soon as it's been stored somewhere safe. */}
            <Button variant="ghost" onClick={() => setShown(null)}>
              Done
            </Button>
          </div>
        </div>
      )}
      {keys.isLoading && <SkeletonList rows={1} />}
      {keys.error && <QueryError error={keys.error} retry={() => keys.refetch()} title="Couldn't load API keys" />}
      {keys.data?.items.length === 0 && <p className="text-sm text-muted">No API keys yet.</p>}
      <ul className="divide-y divide-border">
        {keys.data?.items.map((k) => (
          <li key={k.id} className="flex items-center gap-3 py-2 text-sm">
            <div className="min-w-0 flex-1">
              <p className="font-medium">{k.name}</p>
              <p className="text-xs text-muted">
                {k.prefix}… · {k.last_used_at ? `used ${relative(k.last_used_at)}` : "never used"}
              </p>
            </div>
            <Badge>{k.role}</Badge>
            <Button size="sm" variant="ghost" className="text-danger" loading={revoke.isPending && revoke.variables === k.id} onClick={async () => (await confirm({ title: `Revoke "${k.name}"?`, body: "Anything using this key stops working straight away.", action: "Revoke key", danger: true })) && revoke.mutate(k.id)}>
              Revoke
            </Button>
          </li>
        ))}
      </ul>
      <form
        className="mt-3 flex flex-wrap items-start gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim() && !create.isPending) create.mutate();
        }}
      >
        <div className="min-w-48 flex-1">
          <Field label="Key name" error={create.error?.message}>
            {(p) => <Input {...p} autoComplete="off" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="Zapier" />}
          </Field>
        </div>
        <FieldAction>
          <Select aria-label="Access" className="w-36" value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="member">Read & write</option>
            <option value="viewer">Read only</option>
          </Select>
          <Button type="submit" loading={create.isPending} disabled={!name.trim()}>
            Create key
          </Button>
        </FieldAction>
      </form>
    </Card>
  );
}

// ------------------------------------------------------------------ webhooks

interface Hook {
  id: string;
  url: string;
  events: string[];
  enabled: number;
  last_status: number | null;
  last_error: string | null;
  last_attempt_at: number | null;
  consecutive_failures: number;
}

export function Webhooks() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const copy = useCopy();
  const hooks = useQuery({ queryKey: ["w", wid, "webhooks"], queryFn: () => api<{ items: Hook[]; events: string[] }>(`/w/${wid}/webhooks`) });
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<string[]>(["*"]);
  const [secret, setSecret] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["w", wid, "webhooks"] });
  const create = useMutation({
    mutationFn: () => api<{ secret: string }>(`/w/${wid}/webhooks`, { body: { url: url.trim(), events } }),
    onSuccess: (r) => {
      setSecret(r.secret);
      setUrl("");
      refresh();
    },
  });
  const act = useMutation({
    mutationFn: ({ id, op }: { id: string; op: "test" | "delete" | "enable" | "disable" }) =>
      op === "test"
        ? api(`/w/${wid}/webhooks/${id}/test`, { method: "POST" })
        : op === "delete"
          ? api(`/w/${wid}/webhooks/${id}`, { method: "DELETE" })
          : api(`/w/${wid}/webhooks/${id}`, { method: "PATCH", body: { enabled: op === "enable" } }),
    onSuccess: (_r, v) => {
      refresh();
      if (v.op === "test") toast({ message: "Test event queued", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const toggle = (ev: string) =>
    setEvents((cur) => (ev === "*" ? ["*"] : cur.includes(ev) ? cur.filter((x) => x !== ev) : [...cur.filter((x) => x !== "*"), ev]));

  return (
    <Card title="Webhooks">
      <p className="mb-3 text-sm text-muted">
        We POST JSON to your URL when records change. Requests are signed: verify <code className="rounded bg-surface-2 px-1">X-CRM-Signature</code>{" "}
        (HMAC-SHA256 of <code className="rounded bg-surface-2 px-1">timestamp.body</code>) with the endpoint's secret.
      </p>
      {secret && (
        <div role="status" className="mb-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
          <p className="mb-2 font-medium">Signing secret (shown once):</p>
          <div className="flex gap-2">
            <Input readOnly value={secret} aria-label="Webhook signing secret" onFocus={(e) => e.target.select()} />
            <Button onClick={() => copy(secret, "Secret copied")}>Copy</Button>
            <Button variant="ghost" onClick={() => setSecret(null)}>
              Done
            </Button>
          </div>
        </div>
      )}
      {hooks.isLoading && <SkeletonList rows={1} />}
      {hooks.error && <QueryError error={hooks.error} retry={() => hooks.refetch()} title="Couldn't load webhooks" />}
      {hooks.data?.items.length === 0 && <p className="text-sm text-muted">No webhooks yet.</p>}
      <ul className="divide-y divide-border">
        {hooks.data?.items.map((h) => {
          // One request per endpoint at a time: no double "Send test", no enable/delete races.
          const busy = act.isPending && act.variables?.id === h.id;
          return (
          <li key={h.id} className="py-2 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-medium" title={h.url}>
                {h.url}
              </span>
              {!h.enabled ? (
                <Badge tone="danger">disabled</Badge>
              ) : h.last_status && h.last_status < 300 ? (
                <Badge tone="success">ok</Badge>
              ) : h.last_error ? (
                <Badge tone="warning">failing</Badge>
              ) : (
                <Badge>no deliveries yet</Badge>
              )}
              <Button size="sm" disabled={busy} loading={busy && act.variables?.op === "test"} onClick={() => act.mutate({ id: h.id, op: "test" })}>
                Send test
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => act.mutate({ id: h.id, op: h.enabled ? "disable" : "enable" })}>
                {h.enabled ? "Disable" : "Enable"}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="text-danger"
                disabled={busy}
                onClick={async () => (await confirm({ title: "Delete this webhook?", body: h.url, action: "Delete webhook", danger: true })) && act.mutate({ id: h.id, op: "delete" })}
              >
                Delete
              </Button>
            </div>
            <p className="mt-0.5 text-xs text-muted">
              {h.events.join(", ")}
              {h.last_attempt_at && ` · last attempt ${relative(h.last_attempt_at)}`}
              {h.last_error && ` · ${h.last_error}`}
            </p>
          </li>
          );
        })}
      </ul>
      <form
        className="mt-3 space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (url.trim() && events.length && !create.isPending) create.mutate();
        }}
      >
        <Field label="Endpoint URL" error={create.error?.message}>
          {(p) => <Input {...p} type="url" inputMode="url" autoComplete="off" autoCapitalize="none" spellCheck={false} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/crm-webhook" />}
        </Field>
        <fieldset>
          <legend className="mb-1 text-xs font-medium text-muted">Events</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
            {["*", ...(hooks.data?.events ?? [])].map((ev) => (
              <label key={ev} className="flex items-center gap-1.5">
                <input type="checkbox" className="size-4 accent-[var(--color-accent)]" checked={events.includes(ev)} onChange={() => toggle(ev)} />
                {ev === "*" ? "All events" : ev}
              </label>
            ))}
          </div>
        </fieldset>
        <Button type="submit" loading={create.isPending} disabled={!url || !events.length}>
          Add webhook
        </Button>
      </form>
    </Card>
  );
}

// ------------------------------------------------------------------ automations

interface Automation {
  id: string;
  name: string;
  trigger: { type: string; object_type?: string; object_id?: string; stage_id?: string };
  delay_minutes: number;
  actions: { type: string; title?: string; due_in_days?: number; assign_to?: string; user_id?: string; subject?: string; message?: string }[];
  enabled: number;
  run_count: number;
  last_run_at: number | null;
  last_error: string | null;
}

export function Automations() {
  const { wid, isAdmin } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const pipelines = usePipelines(wid);
  const members = useMembers(wid);
  const autos = useQuery({ queryKey: ["w", wid, "automations"], queryFn: () => api<{ items: Automation[] }>(`/w/${wid}/automations`) });
  const stages = pipelines.data?.flatMap((p) => p.stages.map((s) => ({ ...s, label: pipelines.data!.length > 1 ? `${p.name} › ${s.name}` : s.name }))) ?? [];

  const [name, setName] = useState("");
  const [trigger, setTrigger] = useState("stage_changed");
  const [objectType, setObjectType] = useState("deals");
  const [stageId, setStageId] = useState("");
  const objects = useObjects(wid);
  const [delayDays, setDelayDays] = useState("0");
  const [action, setAction] = useState("create_task");
  const [title, setTitle] = useState("Follow up on {{name}}");
  const [dueDays, setDueDays] = useState("0");
  const [assignTo, setAssignTo] = useState("owner");
  const [ownerId, setOwnerId] = useState("");
  const [subject, setSubject] = useState("{{name}} needs attention");
  const [message, setMessage] = useState("");
  const refresh = () => qc.invalidateQueries({ queryKey: ["w", wid, "automations"] });

  const create = useMutation({
    mutationFn: () => {
      const t =
        trigger === "record_created"
          ? objectType.startsWith("records:")
            ? { type: trigger, object_type: "records", object_id: objectType.slice(8) }
            : { type: trigger, object_type: objectType }
          : trigger === "stage_changed"
            ? { type: trigger, stage_id: stageId || stages[0]?.id }
            : { type: trigger };
      const a =
        action === "create_task"
          ? { type: action, title, due_in_days: Number(dueDays) || 0, assign_to: assignTo }
          : action === "set_owner"
            ? { type: action, user_id: ownerId || members.data?.members[0]?.id }
            : { type: action, subject, message };
      return api(`/w/${wid}/automations`, {
        body: { name, trigger: t, delay_minutes: Math.round((Number(delayDays) || 0) * 24 * 60), actions: [a] },
      });
    },
    onSuccess: () => {
      setName("");
      refresh();
      toast({ message: "Automation created", tone: "info" });
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/automations/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const toggle = useMutation({
    mutationFn: (a: Automation) => api(`/w/${wid}/automations/${a.id}`, { method: "PUT", body: { ...a, enabled: !a.enabled } }),
    onSuccess: refresh,
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const describe = (a: Automation) => {
    const when =
      a.trigger.type === "record_created"
        ? `a ${
            a.trigger.object_type === "records"
              ? (objects.data?.find((o) => o.id === a.trigger.object_id)?.singular.toLowerCase() ?? "custom record")
              : a.trigger.object_type === "people"
                ? "person"
                : a.trigger.object_type?.replace(/s$/, "").replace(/ie$/, "y")
          } is created`
        : a.trigger.type === "stage_changed"
          ? `a deal enters ${stages.find((s) => s.id === a.trigger.stage_id)?.label ?? "a stage"}`
          : a.trigger.type === "deal_won"
            ? "a deal is won"
            : "a deal is lost";
    const wait = a.delay_minutes ? `, wait ${+(a.delay_minutes / 1440).toFixed(2)} day(s) and if nothing changed` : "";
    const what = a.actions
      .map((x) =>
        x.type === "create_task"
          ? `create task "${x.title}"`
          : x.type === "set_owner"
            ? (() => {
                const m = members.data?.members.find((u) => u.id === x.user_id);
                return `assign to ${m?.name || m?.email || "a member"}`;
              })()
            : `email the owner "${x.subject}"`,
      )
      .join(", ");
    return `When ${when}${wait}: ${what}.`;
  };

  return (
    <Card title="Automations">
      <p className="mb-3 text-sm text-muted">Let the CRM do the busywork. Use {"{{name}}"} to insert the record's name.</p>
      {autos.isLoading && <SkeletonList rows={1} />}
      {autos.error && <QueryError error={autos.error} retry={() => autos.refetch()} title="Couldn't load automations" />}
      <ul className="divide-y divide-border">
        {autos.data?.items.map((a) => (
          <li key={a.id} className="py-2 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="flex-1 font-medium">{a.name}</span>
              {a.last_error ? <Badge tone="warning">last run failed</Badge> : <Badge>{a.run_count} runs</Badge>}
              {isAdmin && (
                <>
                  <Button size="sm" variant="ghost" disabled={toggle.isPending && toggle.variables?.id === a.id} onClick={() => toggle.mutate(a)}>
                    {a.enabled ? "Pause" : "Resume"}
                  </Button>
                  <Button size="sm" variant="ghost" className="text-danger" loading={remove.isPending && remove.variables === a.id} onClick={async () => (await confirm({ title: `Delete "${a.name}"?`, body: "It stops running. Tasks and changes it already made stay.", action: "Delete automation", danger: true })) && remove.mutate(a.id)}>
                    Delete
                  </Button>
                </>
              )}
            </div>
            <p className="text-xs text-muted">
              {!a.enabled && "Paused · "}
              {describe(a)}
              {a.last_error && ` Last error: ${a.last_error}`}
            </p>
          </li>
        ))}
        {autos.data?.items.length === 0 && <li className="py-2 text-sm text-muted">No automations yet.</li>}
      </ul>

      {isAdmin && (
        <form
          className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && !create.isPending && !(action === "notify_owner" && !message.trim())) create.mutate();
          }}
        >
          <div className="sm:col-span-2">
            <Field label="Name" error={create.error ? (create.error instanceof ApiError ? create.error.message : "Couldn't reach the server. Check your connection and try again.") : undefined}>
              {(p) => <Input {...p} autoComplete="off" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="Chase stalled proposals" />}
            </Field>
          </div>
          <Field label="When">
            {(p) => (
              <Select {...p} value={trigger} onChange={(e) => setTrigger(e.target.value)}>
                <option value="stage_changed">A deal enters a stage</option>
                <option value="record_created">A record is created</option>
                <option value="deal_won">A deal is won</option>
                <option value="deal_lost">A deal is lost</option>
              </Select>
            )}
          </Field>
          {trigger === "stage_changed" && (
            <Field label="Stage">
              {(p) => (
                <Select {...p} value={stageId || stages[0]?.id} onChange={(e) => setStageId(e.target.value)}>
                  {stages.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )}
          {trigger === "record_created" && (
            <Field label="Record type">
              {(p) => (
                <Select {...p} value={objectType} onChange={(e) => setObjectType(e.target.value)}>
                  <option value="deals">Deal</option>
                  <option value="people">Person</option>
                  <option value="companies">Company</option>
                  {objects.data?.map((o) => (
                    <option key={o.id} value={`records:${o.id}`}>
                      {o.singular}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )}
          <Field label="Wait (days)" hint="0 = right away. With a wait, it only runs if the deal is still in that stage.">
            {(p) => <Input {...p} type="number" inputMode="decimal" min="0" max="90" step="0.5" value={delayDays} onChange={(e) => setDelayDays(e.target.value)} />}
          </Field>
          <Field label="Then">
            {(p) => (
              <Select {...p} value={action} onChange={(e) => setAction(e.target.value)}>
                <option value="create_task">Create a task</option>
                <option value="set_owner">Assign an owner</option>
                <option value="notify_owner">Email the owner</option>
              </Select>
            )}
          </Field>
          {action === "create_task" && (
            <>
              <Field label="Task title">{(p) => <Input {...p} autoComplete="off" value={title} onChange={(e) => setTitle(e.target.value)} />}</Field>
              <Field label="Due in (days)">
                {(p) => <Input {...p} type="number" inputMode="numeric" min="0" max="365" value={dueDays} onChange={(e) => setDueDays(e.target.value)} />}
              </Field>
              <Field label="Assign to">
                {(p) => (
                  <Select {...p} value={assignTo} onChange={(e) => setAssignTo(e.target.value)}>
                    <option value="owner">Record owner</option>
                    <option value="actor">Whoever made the change</option>
                    <option value="unassigned">Nobody</option>
                  </Select>
                )}
              </Field>
            </>
          )}
          {action === "set_owner" && (
            <Field label="Owner">
              {(p) => (
                <Select {...p} value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
                  {members.data?.members.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name ?? m.email}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )}
          {action === "notify_owner" && (
            <>
              <Field label="Subject">{(p) => <Input {...p} autoComplete="off" value={subject} onChange={(e) => setSubject(e.target.value)} />}</Field>
              <div className="sm:col-span-2">
                <Field label="Message">{(p) => <Textarea {...p} value={message} onChange={(e) => setMessage(e.target.value)} />}</Field>
              </div>
            </>
          )}
          <div className="sm:col-span-2">
            <Button type="submit" variant="primary" loading={create.isPending} disabled={!name.trim() || (action === "notify_owner" && !message.trim())}>
              Create automation
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ duplicates

export function Duplicates() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [type, setType] = useState<"people" | "companies">("people");
  const dups = useQuery({
    queryKey: ["w", wid, "duplicates", type],
    queryFn: () => api<{ groups: Record<string, unknown>[][] }>(`/w/${wid}/duplicates/${type}`),
  });
  const merge = useMutation({
    mutationFn: ({ keep, drop }: { keep: string; drop: string }) => api(`/w/${wid}/${type}/${keep}/merge`, { body: { duplicate_id: drop } }),
    onSuccess: () => {
      invalidateRecords(qc, wid);
      toast({ message: "Merged", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const label = (r: Record<string, unknown>) =>
    type === "people" ? `${personName(r)}${r.email ? ` · ${r.email}` : ""}${r.company_name ? ` · ${r.company_name}` : ""}` : `${r.name}${r.domain ? ` · ${r.domain}` : ""}`;

  return (
    <Card
      title="Duplicates"
      actions={
        <Select aria-label="Record type" className="h-8 w-32 text-xs" value={type} onChange={(e) => setType(e.target.value as "people" | "companies")}>
          <option value="people">People</option>
          <option value="companies">Companies</option>
        </Select>
      }
    >
      {dups.isLoading && <SkeletonList rows={1} />}
      {dups.error && <QueryError error={dups.error} retry={() => dups.refetch()} title="Couldn't check for duplicates" />}
      {dups.data?.groups.length === 0 && <p className="text-sm text-muted">No likely duplicates found.</p>}
      <ul className="space-y-3">
        {dups.data?.groups.map((g) => (
          <li key={String(g[0].id)} className="rounded-md border border-border p-3 text-sm">
            <p className="mb-2 text-xs text-muted">Keep the first record; merge the others into it. Their history, deals and tasks move over.</p>
            <p className="font-medium">{label(g[0])}</p>
            {g.slice(1).map((r) => (
              <div key={String(r.id)} className="mt-1 flex items-center justify-between gap-2">
                <span className="truncate text-muted">{label(r)}</span>
                <Button
                  size="sm"
                  // Only the row being merged spins; the rest wait their turn.
                  loading={merge.isPending && merge.variables?.drop === String(r.id)}
                  disabled={merge.isPending}
                  onClick={async () =>
                    (await confirm({
                      title: "Merge these two records?",
                      body: (
                        <>
                          <strong className="text-fg">{label(r)}</strong> is merged into <strong className="text-fg">{label(g[0])}</strong>: its history, deals and tasks move
                          over and the duplicate is removed. This can't be undone.
                        </>
                      ),
                      action: "Merge",
                    })) && merge.mutate({ keep: String(g[0].id), drop: String(r.id) })
                  }
                >
                  Merge into first
                </Button>
              </div>
            ))}
          </li>
        ))}
      </ul>
    </Card>
  );
}
