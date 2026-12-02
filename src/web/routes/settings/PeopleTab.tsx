import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useWorkspace } from "../../components/Shell";
import { Badge, Button, Card, Field, FieldAction, Input, QueryError, Select, SkeletonList, useConfirm, useToast } from "../../components/ui";
import { api, type Member } from "../../lib/api";
import { useMembers } from "../../lib/hooks";
import { AuditLogCard, MemberPermissionsCard } from "../ExtrasSettings";
import { SsoCard } from "../SsoSettings";
import { ReassignMemberDialog, VisibilitySettingsCard } from "../GrowthSettingsCards";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function PeopleTab() {
  const { isAdmin } = useWorkspace();
  return (
    <>
      <Members />
      {isAdmin && <MemberPermissionsCard />}
      {isAdmin && <VisibilitySettingsCard />}
      {isAdmin && <SsoCard />}
      {isAdmin && <AuditLogCard />}
    </>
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
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={transfer.isPending && transfer.variables === m.id}
                    onClick={async () =>
                      (await confirm({
                        title: `Make ${m.name ?? m.email} the owner?`,
                        body: "They'll be able to delete the workspace and manage backups. You'll become an admin.",
                        action: "Make owner",
                      })) && transfer.mutate(m.id)
                    }
                  >
                    Make owner
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-danger"
                  loading={removeMember.isPending && removeMember.variables === m.id}
                  onClick={async () =>
                    (await confirm({
                      title: `Remove ${m.name ?? m.email}?`,
                      body: "They lose access to this workspace straight away. Records they own stay as they are.",
                      action: "Remove member",
                      danger: true,
                    })) && removeMember.mutate(m.id)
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
