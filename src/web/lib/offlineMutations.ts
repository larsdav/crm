import type { QueryClient } from "@tanstack/react-query";
import { api } from "./api";

/**
 * Edits that are kept while offline and sent later, even if the page is reloaded in between.
 * TanStack Query saves paused mutations with the offline cache; after a reload it needs a
 * function registered under the same key to send them, which is what these defaults are.
 * Variables carry everything the request needs (they are what gets saved).
 */
export const OFFLINE_MUTATIONS = {
  patchRecord: ["offline", "patch-record"],
  addNote: ["offline", "add-note"],
  setTaskDone: ["offline", "task-done"],
} as const;

export interface PatchRecordVars {
  wid: string;
  type: string;
  id: string;
  patch: Record<string, unknown>;
}
export interface AddNoteVars {
  wid: string;
  note: { target_type: string; target_id: string; body: string; type: string; occurred_at?: number; client_id?: string };
}
export interface TaskDoneVars {
  wid: string;
  taskId: string;
  done: boolean;
}

export function registerOfflineMutations(qc: QueryClient) {
  // A field edit replayed after a reload has no cached version to check against: the server
  // applies it to the record as it is then (the person made it while the record looked as it did).
  qc.setMutationDefaults(OFFLINE_MUTATIONS.patchRecord, {
    mutationFn: (v: PatchRecordVars) => api(`/w/${v.wid}/${v.type}/${v.id}`, { method: "PATCH", body: v.patch }),
  });
  qc.setMutationDefaults(OFFLINE_MUTATIONS.addNote, {
    mutationFn: (v: AddNoteVars) => api(`/w/${v.wid}/notes`, { body: v.note }),
  });
  qc.setMutationDefaults(OFFLINE_MUTATIONS.setTaskDone, {
    mutationFn: (v: TaskDoneVars) => api(`/w/${v.wid}/tasks/${v.taskId}`, { method: "PATCH", body: { done: v.done } }),
  });
}
