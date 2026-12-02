import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useWorkspace } from "../../components/Shell";
import { Button, Card, Input, QueryError, useCopy, useToast } from "../../components/ui";
import { api } from "../../lib/api";
import { ApiKeys, Webhooks } from "../Automation";
import { LeadFormsCard } from "../ExtrasSettings";
import { ChatAlertsCard } from "../WorkspaceSettingsCards";

export function IntegrationsTab() {
  const { isAdmin } = useWorkspace();
  return (
    <>
      <EmailCapture />
      {isAdmin && <ChatAlertsCard />}
      {isAdmin && <LeadFormsCard />}
      {isAdmin && <ApiKeys />}
      {isAdmin && <Webhooks />}
    </>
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
