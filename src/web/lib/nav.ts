import { sameSitePath } from "../../shared/links";

/** Post-login destinations come from the URL (?next=) and sessionStorage, so they're untrusted. */
export function safeNext(value: unknown): string | undefined {
  return sameSitePath(value, location.origin) ?? undefined;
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
