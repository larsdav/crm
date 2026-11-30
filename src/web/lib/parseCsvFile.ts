import { parseCsv } from "./csv";

/** Raised when the file itself can't be read or parsed (not when the worker can't start). */
export class CsvReadError extends Error {}

let nextId = 0;

/** Parse on this thread: the fallback when a worker can't be started. */
async function parseHere(file: Blob): Promise<string[][]> {
  try {
    return parseCsv(await file.text());
  } catch (e) {
    throw new CsvReadError(e instanceof Error ? e.message : String(e));
  }
}

/**
 * Read and parse a CSV file in a Web Worker. If the worker can't be created or fails to
 * load (old browser, blocked script, CSP), parsing falls back to the main thread, so the
 * import still works. A file that can't be read rejects with CsvReadError either way.
 */
export function parseCsvFile(file: Blob): Promise<string[][]> {
  let worker: Worker;
  try {
    worker = new Worker(new URL("./csv.worker.ts", import.meta.url), { type: "module", name: "csv-parser" });
  } catch {
    return parseHere(file);
  }
  const id = ++nextId;
  return new Promise<string[][]>((resolve, reject) => {
    const done = () => worker.terminate();
    worker.onmessage = (e: MessageEvent<{ id: number; rows?: string[][]; error?: string }>) => {
      if (e.data.id !== id) return;
      done();
      if (e.data.rows) resolve(e.data.rows);
      else reject(new CsvReadError(e.data.error ?? "Couldn't read that file"));
    };
    // The worker script failed to load or crashed: parse here instead.
    const fallback = (e: Event) => {
      e.preventDefault?.();
      done();
      parseHere(file).then(resolve, reject);
    };
    worker.onerror = fallback;
    worker.onmessageerror = fallback;
    try {
      worker.postMessage({ id, file });
    } catch {
      done();
      parseHere(file).then(resolve, reject);
    }
  });
}
