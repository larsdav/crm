import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { api, type FieldDef, type Me, type Member, type ObjectDef, type Pipeline } from "./api";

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

    const invalidate = () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => qc.invalidateQueries({ queryKey: ["w", wid] }), 150);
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
        if (e.data !== "pong") invalidate();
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
