/// <reference lib="webworker" />
/**
 * Reads and parses a CSV file off the main thread, so a large import file doesn't
 * freeze the page. Request: { id, file }. Reply: { id, rows } or { id, error }.
 */
import { parseCsv } from "./csv";

const scope = self as unknown as DedicatedWorkerGlobalScope;
scope.onmessage = async (e: MessageEvent<{ id: number; file: Blob }>) => {
  const { id, file } = e.data;
  try {
    scope.postMessage({ id, rows: parseCsv(await file.text()) });
  } catch (err) {
    scope.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
};
