import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { api, type FieldDef, type Me, type Member, type ObjectDef, type Pipeline } from "./api";

/**
 * Settings-type data that only changes when someone edits it on purpose. A
 * record change elsewhere doesn't refetch these; their own editors (and live
 * updates naming them) refresh them explicitly.
 */
const STABLE = new Set(["pipelines", "members", "objects", "fields", "features", "products", "quote-settings", "email-settings", "api-keys", "webhooks", "automations"]);

/** After a record changes: refresh the workspace's data, except settings-type lists (plus any named in `also`). */
export function invalidateWorkspace(qc: QueryClient, wid: string, ...also: string[]) {
  return qc.invalidateQueries({
    predicate: (q) => q.queryKey[0] === "w" && q.queryKey[1] === wid && (!STABLE.has(String(q.queryKey[2])) || also.includes(String(q.queryKey[2]))),
  });
}

/** Live change events name what changed; settings-type changes refresh their own list too. */
const LIVE_STABLE: Record<string, string> = { pipelines: "pipelines", fields: "fields", objects: "objects", products: "products" };

export const useMe = () => useQuery({ queryKey: ["me"], queryFn: () => api<Me>("/me"), staleTime: 60_000, retry: false });

export const usePipelines = (wid: string) =>
  useQuery({
    queryKey: ["w", wid, "pipelines"],
    queryFn: () => api<{ items: Pipeline[] }>(`/w/${wid}/pipelines`).then((r) => r.items),
    staleTime: 5 * 60_000,
  });

export const useFields = (wid: string) =>
  useQuery({
    queryKey: ["w", wid, "fields"],
    queryFn: () => api<{ items: FieldDef[] }>(`/w/${wid}/fields`).then((r) => r.items),
    staleTime: 5 * 60_000,
  });

export const useObjects = (wid: string) =>
  useQuery({
    queryKey: ["w", wid, "objects"],
    queryFn: () => api<{ items: ObjectDef[] }>(`/w/${wid}/objects`).then((r) => r.items),
    staleTime: 5 * 60_000,
  });

export const useFeatures = (wid: string) =>
  useQuery({
    queryKey: ["w", wid, "features"],
    queryFn: () => api<{ ai: boolean; semantic_search: boolean }>(`/w/${wid}/features`),
    staleTime: Infinity,
  });

export const useMembers = (wid: string) =>
  useQuery({
    queryKey: ["w", wid, "members"],
    queryFn: () =>
      api<{ members: Member[]; invites: { id: string; email: string; role: string; expires_at: number }[] }>(`/w/${wid}/members`),
    staleTime: 5 * 60_000,
  });

/**
 * Subscribe to the workspace's live change feed. Each change marks the
 * workspace's cached queries stale; only queries on screen refetch.
 */
export function useLiveUpdates(wid: string) {
  const qc = useQueryClient();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    let ws: WebSocket | null = null;
    let ping: ReturnType<typeof setInterval> | undefined;
    let retry = 0;
    let stopped = false;
    let reconnect: ReturnType<typeof setTimeout> | undefined;

    // Coalesce bursts of changes into one refresh.
    const pending = new Set<string>();
    const invalidate = (objectType?: string) => {
      if (objectType && LIVE_STABLE[objectType]) pending.add(LIVE_STABLE[objectType]);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        invalidateWorkspace(qc, wid, ...pending);
        pending.clear();
      }, 150);
    };
    const connect = () => {
      const proto = location.protocol === "https:" ? "wss" : "ws";
      ws = new WebSocket(`${proto}://${location.host}/api/w/${wid}/live`);
      ws.onopen = () => {
        // Catch up on anything missed while disconnected.
        if (retry > 0) invalidate();
        retry = 0;
        ping = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send("ping"), 30_000);
      };
      ws.onmessage = (e) => {
        if (e.data === "pong") return;
        let type: string | undefined;
        try {
          type = JSON.parse(String(e.data)).object_type;
        } catch {
          // Unknown message: refresh as usual.
        }
        invalidate(type);
      };
      ws.onclose = (e) => {
        clearInterval(ping);
        if (stopped || e.code === 4403) return;
        const delay = Math.min(30_000, 1000 * 2 ** retry++) * (0.5 + Math.random() / 2);
        reconnect = setTimeout(connect, delay);
      };
    };
    connect();
    return () => {
      stopped = true;
      clearInterval(ping);
      clearTimeout(reconnect);
      ws?.close(1000);
    };
  }, [wid, qc]);
}

/** Global keyboard shortcut helper; ignores keystrokes while typing in fields. */
export function useHotkey(match: (e: KeyboardEvent) => boolean, handler: () => void) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const typing = t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName);
      if (match(e) && (!typing || e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        ref.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [match]);
}
