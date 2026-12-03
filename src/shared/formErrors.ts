import { ApiError } from "./apiError";

/** Turns the validator's wording into something a person can act on. */
export function friendly(message: string): string {
  if (/received undefined|received null|required/i.test(message)) return "This field is required.";
  if (/too small.*>=? ?1 char|at least 1 char/i.test(message)) return "This field is required.";
  if (/^invalid input/i.test(message)) return "That value isn't valid.";
  return message;
}

export type FieldErrors = Record<string, string> & { _?: string };

/**
 * Maps a failed save to messages under each field (`errors[path]`), plus `_` for anything the
 * form has no field for, so no problem the server found is hidden. `shown` lists the paths
 * that have a field on screen; `labels` names the rest.
 */
export function fieldErrors(err: unknown, shown: readonly string[], labels: Record<string, string> = {}): FieldErrors {
  if (err instanceof ApiError && err.errors?.length) {
    const out: FieldErrors = {};
    const rest: string[] = [];
    for (const e of err.errors) {
      // Errors inside a list (lines.2.quantity) belong to the list's field.
      const top = shown.includes(e.path) ? e.path : shown.find((p) => e.path.startsWith(`${p}.`));
      if (top) out[top] ??= friendly(e.message);
      else rest.push(`${labels[e.path] ?? labels[e.path.split(".")[0]] ?? e.path}: ${friendly(e.message)}`);
    }
    if (rest.length) out._ = rest.join(" ");
    return out;
  }
  return { _: err instanceof ApiError ? err.message : "Couldn't save. Check your connection and try again." };
}

/** One line naming every field at fault, for forms that report problems in a toast. */
export function errorText(err: unknown, labels: Record<string, string> = {}): string {
  if (err instanceof ApiError && err.errors?.length) {
    return err.errors.map((e) => `${labels[e.path] ?? labels[e.path.split(".")[0]] ?? e.path}: ${friendly(e.message)}`).join(" ");
  }
  return err instanceof ApiError ? err.message : err instanceof Error && err.message !== "Failed to fetch" ? err.message : "Couldn't reach Clearline. Check your connection and try again.";
}
