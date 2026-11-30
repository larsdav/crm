import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Command } from "cmdk";
import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { TYPE_LABEL } from "../lib/format";
import { useWorkspace } from "./Shell";
import { Dialog } from "./ui";

interface Hit {
  object_type: string;
  object_id: string;
  kind?: string | null;
  title: string;
  snippet: string;
  target: string | null;
  match?: "keyword" | "semantic" | "both";
}

function useDebounced<T>(value: T, ms: number) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { wid, openCreate, canEdit } = useWorkspace();
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const debounced = useDebounced(q.trim(), 150);
  const results = useQuery({
    queryKey: ["w", wid, "search", debounced],
    queryFn: ({ signal }) => api<{ items: Hit[] }>(`/w/${wid}/search?q=${encodeURIComponent(debounced)}`, { signal }),
    enabled: debounced.length > 0,
    placeholderData: (p) => p,
  });

  const go = (fn: () => void) => {
    onClose();
    fn();
  };

  const nav = [
    { label: "Go to Today", to: "/w/$wid" as const },
    { label: "Go to People", to: "/w/$wid/people" as const },
    { label: "Go to Companies", to: "/w/$wid/companies" as const },
    { label: "Go to Deals", to: "/w/$wid/deals" as const },
    { label: "Go to Tasks", to: "/w/$wid/tasks" as const },
    { label: "Go to Settings", to: "/w/$wid/settings" as const },
  ];

  return (
    <Dialog open={open} onClose={onClose} title="Search and commands">
      <Command shouldFilter={false} label="Command palette" className="-mx-1">
        <Command.Input
          autoFocus
          value={q}
          onValueChange={setQ}
          placeholder="Search people, companies, deals, notes… or type a command"
          className="h-10 w-full rounded-md border border-border bg-bg px-3 text-sm focus:border-accent focus:outline-none"
        />
        <Command.List className="mt-2 max-h-[60vh] overflow-auto">
          <Command.Empty className="px-3 py-6 text-center text-sm text-muted">No results</Command.Empty>
          {debounced && results.data && results.data.items.length > 0 && (
            <Command.Group heading="Results" className="text-xs text-muted [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1">
              {results.data.items.map((h) => (
                <Command.Item
                  key={`${h.object_type}:${h.object_id}`}
                  value={`${h.object_type}:${h.object_id}`}
                  onSelect={() =>
                    go(() => {
                      const [type, id] = (h.target ?? "").split(":");
                      if (type && id) navigate({ to: "/w/$wid/$type/$id", params: { wid, type, id } });
                      else navigate({ to: "/w/$wid/tasks", params: { wid } });
                    })
                  }
                  className="flex cursor-pointer items-center justify-between gap-3 rounded-md px-2 py-2 text-sm text-fg"
                >
                  <span className="min-w-0">
                    <span className="block truncate">{h.title || h.snippet}</span>
                    {h.title && h.snippet && <span className="block truncate text-xs text-muted">{h.snippet}</span>}
                  </span>
                  <span className="shrink-0 text-xs text-muted">
                    {h.match === "semantic" && <span className="mr-1.5 rounded bg-accent-soft px-1 text-accent" title="Matched by meaning, not exact words">≈ meaning</span>}
                    {h.kind ?? TYPE_LABEL[h.object_type]?.one}
                  </span>
                </Command.Item>
              ))}
            </Command.Group>
          )}
          {!debounced && (
            <>
              {canEdit && (
                <Command.Group heading="Create" className="text-xs text-muted [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1">
                  {(["people", "companies", "deals", "tasks"] as const).map((t) => (
                    <Command.Item
                      key={t}
                      value={`create-${t}`}
                      onSelect={() => go(() => openCreate(t))}
                      className="cursor-pointer rounded-md px-2 py-2 text-sm text-fg"
                    >
                      New {TYPE_LABEL[t].one.toLowerCase()}
                    </Command.Item>
                  ))}
                </Command.Group>
              )}
              <Command.Group heading="Navigate" className="text-xs text-muted [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1">
                {nav.map((n) => (
                  <Command.Item
                    key={n.to}
                    value={n.label}
                    onSelect={() => go(() => navigate({ to: n.to, params: { wid } }))}
                    className="cursor-pointer rounded-md px-2 py-2 text-sm text-fg"
                  >
                    {n.label}
                  </Command.Item>
                ))}
              </Command.Group>
            </>
          )}
        </Command.List>
      </Command>
    </Dialog>
  );
}
