import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { renderEmailTemplate } from "../../../shared/extras-core";
import { IconMail } from "../Icons";
import { Button, Dialog, Field, Input, Select, Textarea, useToast } from "../ui";
import { api, type Rec } from "../../lib/api";
import { invalidateRecords, useFeatures, useMe } from "../../lib/hooks";
import { formatBytes } from "./RecordSidebarCards";

export interface EmailRecipient {
  id: string;
  email: string;
  name: string;
  firstName: string;
  lastName: string;
  companyName: string;
  role?: string;
}

const MAX_ATTACHMENTS = 5;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;

function withSignature(text: string, signature: string): string {
  const sig = signature.trim();
  if (!sig) return text;
  if (text.includes(sig)) return text;
  return `${text.replace(/\s+$/, "")}\n\n--\n${sig}`;
}

/** Compose an email to a contact (from a Person or Deal page) and log it automatically. */
export function SendEmailDialog({
  wid,
  recordType,
  recordId,
  dealId,
  recipients,
  attachments,
}: {
  wid: string;
  recordType: "people" | "deals";
  recordId: string;
  dealId?: string;
  recipients: EmailRecipient[];
  attachments: Rec[];
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const me = useMe();
  const features = useFeatures(wid);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [open, setOpen] = useState(false);
  const [selectedRecipientId, setSelectedRecipientId] = useState(recipients[0]?.id ?? "");
  const recipient = recipients.find((x) => x.id === selectedRecipientId) ?? recipients[0];
  const personId = recipient.id;
  const to = recipient.email;
  const firstName = recipient.firstName;
  const lastName = recipient.lastName;
  const companyName = recipient.companyName;

  const signature = me.data?.user.email_signature?.trim() ?? "";
  const greeting = `Hi${firstName ? ` ${firstName}` : ""},\n\n`;
  const defaultBody = signature ? `${greeting}\n--\n${signature}` : greeting;

  const [subject, setSubject] = useState("");
  const [body, setBody] = useState(defaultBody);
  const [edited, setEdited] = useState(false);
  const [selectedTpl, setSelectedTpl] = useState("");
  const [selectedAttachmentIds, setSelectedAttachmentIds] = useState<string[]>([]);

  useEffect(() => {
    if (!edited) setBody(defaultBody);
  }, [defaultBody, edited]);

  // Drop any selected IDs that were removed from the record while the dialog was closed.
  useEffect(() => {
    if (selectedAttachmentIds.length === 0) return;
    const valid = new Set(attachments.map((a) => a.id));
    setSelectedAttachmentIds((prev) => {
      const next = prev.filter((id) => valid.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [attachments, selectedAttachmentIds.length]);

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

  const uploadAttachment = useMutation({
    mutationFn: async (file: File) => {
      if (file.size > MAX_TOTAL_BYTES) throw new Error("File exceeds the 10 MB limit");
      const form = new FormData();
      form.append("file", file);
      const res = await fetch(`/api/w/${wid}/${recordType}/${recordId}/attachments`, {
        method: "POST",
        body: form,
        credentials: "same-origin",
      });
      if (!res.ok) {
        const d = await res.json().catch(() => null);
        throw new Error(d?.detail ?? `Upload failed (${res.status})`);
      }
      return res.json() as Promise<{ id: string; filename: string }>;
    },
    onSuccess: (created) => {
      qc.invalidateQueries({ queryKey: ["w", wid, recordType, recordId] });
      qc.invalidateQueries({ queryKey: ["w", wid, "attachments-usage"] });
      setSelectedAttachmentIds((prev) =>
        prev.includes(created.id) || prev.length >= MAX_ATTACHMENTS ? prev : [...prev, created.id],
      );
      toast({ message: `Attached ${created.filename}`, tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const aiDraft = useMutation({
    mutationFn: () => api<{ subject: string; body: string }>(`/w/${wid}/people/${personId}/draft-followup`, { body: {} }),
    onSuccess: (d) => {
      setSubject(d.subject);
      setBody(withSignature(d.body, signature));
      setEdited(true);
      toast({ message: "Follow-up drafted", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const send = useMutation({
    mutationFn: () =>
      api(`/w/${wid}/emails`, {
        body: {
          person_id: personId,
          ...(dealId ? { deal_id: dealId } : {}),
          subject,
          body,
          ...(selectedAttachmentIds.length ? { attachment_ids: selectedAttachmentIds } : {}),
        },
      }),
    onSuccess: () => {
      setOpen(false);
      setSubject("");
      setBody(defaultBody);
      setEdited(false);
      setSelectedTpl("");
      setSelectedAttachmentIds([]);
      invalidateRecords(qc, wid, "activities");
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
    setBody(withSignature(renderEmailTemplate(tpl.body, vars), signature));
    setEdited(true);
  };

  const toggleAttachment = (aid: string) => {
    setSelectedAttachmentIds((prev) => {
      if (prev.includes(aid)) return prev.filter((x) => x !== aid);
      if (prev.length >= MAX_ATTACHMENTS) {
        toast({ message: `You can attach up to ${MAX_ATTACHMENTS} files per email`, tone: "error" });
        return prev;
      }
      return [...prev, aid];
    });
  };

  const selectedBytes = attachments
    .filter((a) => selectedAttachmentIds.includes(a.id))
    .reduce((sum, a) => sum + Number(a.size_bytes ?? 0), 0);
  const exceedsBytes = selectedBytes > MAX_TOTAL_BYTES;

  const replyHint = emailSettings.data?.capture_replies
    ? "Sent as plain text. Customer replies are logged to their timeline and forwarded to your inbox."
    : "Sent as plain text. Replies go to your own inbox. BCC your workspace address on replies to log them.";

  return (
    <>
      <Button variant="primary" onClick={() => setOpen(true)}>
        <IconMail size={14} /> Send email
      </Button>
      <Dialog open={open} onClose={() => setOpen(false)} title={recipients.length > 1 ? "Send email" : `Email ${to}`}>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!send.isPending && !exceedsBytes && subject.trim() && body.trim()) send.mutate();
          }}
        >
          {recipients.length > 1 && (
            <Field label="To">
              {(p) => (
                <Select {...p} value={personId} onChange={(e) => setSelectedRecipientId(e.target.value)}>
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
          <Field label="Subject">
            {(p) => <Input {...p} autoFocus autoComplete="off" maxLength={200} value={subject} onChange={(e) => setSubject(e.target.value)} />}
          </Field>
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

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
            <span>
              {signature ? "Your email signature is included." : "No email signature set."}
              {" "}
              <Link
                to="/w/$wid/settings"
                params={{ wid }}
                search={{ section: "account" }}
                className="text-accent hover:underline"
                onClick={() => setOpen(false)}
              >
                {signature ? "Edit signature" : "Add one in settings"}
              </Link>
            </span>
          </div>

          <div className="rounded-md border border-border bg-surface p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-fg">
                Attachments{selectedAttachmentIds.length > 0 ? ` (${selectedAttachmentIds.length}/${MAX_ATTACHMENTS} · ${formatBytes(selectedBytes)})` : ""}
              </span>
              <div>
                <input
                  ref={fileInputRef}
                  type="file"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) uploadAttachment.mutate(file);
                    e.target.value = "";
                  }}
                />
                <Button
                  size="sm"
                  type="button"
                  variant="ghost"
                  loading={uploadAttachment.isPending}
                  onClick={() => fileInputRef.current?.click()}
                >
                  + Upload file
                </Button>
              </div>
            </div>
            {attachments.length > 0 ? (
              <ul className="mt-2 max-h-32 space-y-1 overflow-auto">
                {attachments.map((a) => {
                  const checked = selectedAttachmentIds.includes(a.id);
                  return (
                    <li key={a.id}>
                      <label className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-xs hover:bg-surface-2">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleAttachment(a.id)}
                        />
                        <span className="min-w-0 flex-1 truncate">{String(a.filename)}</span>
                        <span className="shrink-0 text-muted">{formatBytes(Number(a.size_bytes ?? 0))}</span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="mt-1 text-xs text-muted">Upload a file or select one from this record's Files card (up to 5 files, 10 MB total).</p>
            )}
            {exceedsBytes && (
              <p role="alert" className="mt-1.5 text-xs text-danger">
                Selected attachments exceed the 10 MB email limit. Uncheck a file to send.
              </p>
            )}
          </div>

          {send.error && <p role="alert" className="text-sm text-danger">{send.error.message}</p>}
          <div className="flex justify-end gap-2">
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" loading={send.isPending} disabled={!subject.trim() || !body.trim() || exceedsBytes}>
              Send
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
