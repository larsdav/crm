import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useWorkspace } from "../../components/Shell";
import { Button, Card, Field, FieldAction, Input, TypeToConfirm, useToast } from "../../components/ui";
import { api } from "../../lib/api";
import { useMe } from "../../lib/hooks";

export function WorkspaceTab() {
  const { wid, role } = useWorkspace();
  const me = useMe();
  const qc = useQueryClient();
  const toast = useToast();
  const current = me.data?.workspaces.find((w) => w.id === wid)?.name ?? "";
  const [name, setName] = useState(current);
  useEffect(() => {
    setName(current);
  }, [wid, current]);
  const save = useMutation({
    mutationFn: () => api(`/w/${wid}`, { method: "PATCH", body: { name: name.trim() } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["me"] });
      toast({ message: "Saved", tone: "info" });
    },
  });
  return (
    <Card title="Workspace">
      <form
        className="flex items-start gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim() && name.trim() !== current && !save.isPending) save.mutate();
        }}
      >
        <div className="min-w-0 flex-1">
          <Field label="Name" error={save.error?.message}>
            {(p) => <Input {...p} required maxLength={80} autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
        </div>
        <FieldAction>
          <Button type="submit" loading={save.isPending} disabled={!name.trim() || name.trim() === current}>
            Save
          </Button>
        </FieldAction>
      </form>
      {role === "owner" && <DeleteWorkspace name={current} />}
    </Card>
  );
}

function DeleteWorkspace({ name }: { name: string }) {
  const { wid } = useWorkspace();
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const del = useMutation({
    mutationFn: () => api(`/w/${wid}`, { method: "DELETE", body: { confirm_name: name } }),
    onSuccess: async () => {
      localStorage.removeItem("last-workspace");
      qc.removeQueries({ queryKey: ["session-probe"] });
      await qc.invalidateQueries({ queryKey: ["me"] });
      navigate({ to: "/" });
    },
  });
  return (
    <div className="mt-5 border-t border-border pt-4">
      <p className="text-sm font-medium text-danger">Danger zone</p>
      <p className="mb-2 text-xs text-muted">Deletes every record, email, export and backup in this workspace for everyone. This can't be undone.</p>
      <Button variant="danger" size="sm" onClick={() => setOpen(true)}>
        Delete workspace…
      </Button>
      <TypeToConfirm
        open={open}
        onClose={() => setOpen(false)}
        title="Delete workspace"
        description={<>All members lose access immediately and all data is permanently deleted. Download an export first if you might need it.</>}
        phrase={name}
        action="Delete workspace"
        pending={del.isPending}
        error={del.error?.message}
        onConfirm={() => del.mutate()}
      />
    </div>
  );
}
