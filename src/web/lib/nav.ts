/**
 * Post-login destinations come from the URL (?next=) and sessionStorage, so they're
 * untrusted. Only same-origin absolute paths are accepted: one leading slash, not
 * followed by another slash or a backslash (both mean "another host" to browsers),
 * and no backslash anywhere. The server enforces the same rule.
 */
export function safeNext(value: unknown): string | undefined {
  return typeof value === "string" && /^\/(?!\/|\\)/.test(value) && !value.includes("\\") ? value : undefined;
}

const AFTER_LOGIN = "after-login";

export function rememberNext(next: string | undefined) {
  const safe = safeNext(next);
  if (safe) sessionStorage.setItem(AFTER_LOGIN, safe);
}

/** Where to go after signing in; consumed once. */
export function takeNext(): string {
  const dest = safeNext(sessionStorage.getItem(AFTER_LOGIN));
  sessionStorage.removeItem(AFTER_LOGIN);
  return dest ?? "/";
}
