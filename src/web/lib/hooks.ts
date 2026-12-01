import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { fieldsQuery, meQuery, membersQuery, objectsQuery, pipelinesQuery } from "./queries";

export const useMe = () => useQuery(meQuery());
export const usePipelines = (wid: string) => useQuery(pipelinesQuery(wid));
export const useFields = (wid: string) => useQuery(fieldsQuery(wid));
export const useObjects = (wid: string) => useQuery(objectsQuery(wid));

export const useFeatures = (wid: string) =>
  useQuery({
    queryKey: ["w", wid, "features"],
    queryFn: () => api<{ ai: boolean; semantic_search: boolean }>(`/w/${wid}/features`),
    staleTime: Infinity,
  });

export const useMembers = (wid: string) => useQuery(membersQuery(wid));

/** Debounced copy of a value: updates `ms` after the last change. */
export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

// ------------------------------------------------------------------ invalidation

/**
 * Workspace settings-like queries. Editing a record never changes these, so record
 * mutations leave them alone; they're refreshed by their own mutations (and by live
 * "fields"/"objects"/"pipelines" events).
 */
const CONFIG_KEYS = new Set(["pipelines", "fields", "objects", "features", "members", "api-keys", "webhooks", "automations", "exports", "backups", "tags", "notifications"]);
const isConfigKey = (key: readonly unknown[]) => CONFIG_KEYS.has(String(key[2])) || (key[2] === "reports" && key[3] !== "run");

/** When this tab last refreshed after one of its own changes (used to skip the live-feed echo). */
let lastLocalRefresh = 0;

/**
 * Refresh what a record change can affect (lists, record pages, timelines, Today,
 * dashboard, search, report results) without refetching workspace configuration.
 */
export function invalidateRecords(qc: QueryClient, wid: string) {
  lastLocalRefresh = Date.now();
  return qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === "w" && q.queryKey[1] === wid && !isConfigKey(q.queryKey) });
}

/** Refresh named configuration queries, e.g. invalidateConfig(qc, wid, "fields"). "reports" covers the catalog and saved list. */
export function invalidateConfig(qc: QueryClient, wid: string, ...keys: string[]) {
  lastLocalRefresh = Date.now();
  return Promise.all(
    keys.map((k) =>
      qc.invalidateQueries(k === "reports" ? { predicate: (q) => q.queryKey[0] === "w" && q.queryKey[1] === wid && q.queryKey[2] === "reports" && q.queryKey[3] !== "run" } : { queryKey: ["w", wid, k] }),
    ),
  );
}

/** Which configuration a live change event touches, if any. */
const LIVE_CONFIG: Record<string, string[]> = {
  fields: ["fields", "reports"],
  objects: ["objects", "fields", "reports"],
  pipelines: ["pipelines"],
  tags: ["tags"],
  notifications: ["notifications"],
};

/**
 * Subscribe to the workspace's live change feed. Each change marks the affected
 * cached queries stale; only queries on screen refetch. Changes this tab just made
 * itself are skipped: the mutation already refreshed what it touched, and refetching
 * again on the echo would double every request.
 */
export function useLiveUpdates(wid: string, userId: string | undefined, enabled = true) {
  const qc = useQueryClient();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const me = useRef(userId);
  me.current = userId;
  useEffect(() => {
    if (!enabled) return;
    let ws: WebSocket | null = null;
    let ping: ReturnType<typeof setInterval> | undefined;
    let retry = 0;
    let immediateFailures = 0;
    let stopped = false;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    let opening: ReturnType<typeof setTimeout> | undefined;
    const pending = new Set<string>();

    const flush = () => {
      const kinds = [...pending];
      pending.clear();
      if (kinds.includes("*")) {
        qc.invalidateQueries({ queryKey: ["w", wid] });
        return;
      }
      const config = [...new Set(kinds.flatMap((k) => LIVE_CONFIG[k] ?? []))];
      for (const k of config) {
        qc.invalidateQueries(k === "reports" ? { predicate: (q) => q.queryKey[0] === "w" && q.queryKey[1] === wid && q.queryKey[2] === "reports" && q.queryKey[3] !== "run" } : { queryKey: ["w", wid, k] });
      }
      if (kinds.some((k) => !(k in LIVE_CONFIG) || k === "objects")) {
        qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === "w" && q.queryKey[1] === wid && !isConfigKey(q.queryKey) });
      }
    };
    const invalidate = (kind: string) => {
      pending.add(kind);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(flush, 150);
    };
    const connect = () => {
      if (stopped || !navigator.onLine) return;
      let opened = false;
      const proto = location.protocol === "https:" ? "wss" : "ws";
      ws = new WebSocket(`${proto}://${location.host}/api/w/${wid}/live`);
      ws.onopen = () => {
        opened = true;
        immediateFailures = 0;
        // Catch up on anything missed while disconnected.
        if (retry > 0) invalidate("*");
        retry = 0;
        ping = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send("ping"), 30_000);
      };
      ws.onmessage = (e) => {
        if (e.data === "pong") return;
        let msg: { object_type?: string; actor_id?: string | null } = {};
        try {
          msg = JSON.parse(String(e.data));
        } catch {
          // Unknown payload: treat as "something changed".
        }
        const own = !!msg.actor_id && msg.actor_id === me.current && (qc.isMutating() > 0 || Date.now() - lastLocalRefresh < 3000);
        if (!own) invalidate(msg.object_type ?? "*");
      };
      ws.onclose = (e) => {
        clearInterval(ping);
        if (stopped || e.code === 4403 || e.code === 4404 || !navigator.onLine) return;
        if (!opened) {
          immediateFailures++;
          // Repeated immediate rejections usually mean the session expired: re-check /me.
          if (immediateFailures === 2) qc.invalidateQueries({ queryKey: ["me"] });
        }
        const delay = Math.min(30_000, 1000 * 2 ** retry++) * (0.5 + Math.random() / 2);
        reconnect = setTimeout(connect, delay);
      };
    };
    const onOnline = () => {
      if (stopped || ws?.readyState === WebSocket.OPEN || ws?.readyState === WebSocket.CONNECTING) return;
      clearTimeout(reconnect);
      retry = 0;
      connect();
    };
    window.addEventListener("online", onOnline);
    // Deferred a tick so a mount that is immediately torn down (StrictMode, fast navigation)
    // never opens a socket just to close it.
    opening = setTimeout(connect, 0);
    return () => {
      stopped = true;
      window.removeEventListener("online", onOnline);
      clearInterval(ping);
      clearTimeout(reconnect);
      clearTimeout(opening);
      if (timer.current) clearTimeout(timer.current);
      ws?.close(1000);
    };
  }, [wid, qc, enabled]);
}

/** Global keyboard shortcut helper; ignores keystrokes while typing in fields. */
export function useHotkey(match: (e: KeyboardEvent) => boolean, handler: () => void, opts: { allowInDialog?: boolean } = {}) {
  const ref = useRef(handler);
  ref.current = handler;
  const allowInDialog = !!opts.allowInDialog;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const typing = t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName);
      // Single-key shortcuts must not fire behind (or on top of) an open modal.
      if (!allowInDialog && document.querySelector("dialog[open]")) return;
      if (match(e) && (!typing || e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        ref.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [match, allowInDialog]);
}
