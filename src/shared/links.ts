/**
 * Links to other sites built from data we didn't write (public directories, company websites,
 * enrichment results). Only real web addresses come back, normalised by the URL parser: no
 * `javascript:` or other schemes, no embedded user names or passwords, no spaces or quotes.
 */
export function externalLink(value: string | null | undefined, opts: { allowHttp?: boolean } = {}): string | null {
  if (!value || value.length > 2000 || /[\s"'<>\\]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const okScheme = url.protocol === "https:" || (opts.allowHttp && url.protocol === "http:");
  if (!okScheme || url.username || url.password || !url.hostname.includes(".")) return null;
  return url.href;
}

/** HTTPS only (enrichment links, social profiles). */
export const httpsOnly = (value: string | null | undefined) => externalLink(value);

/**
 * Where to go after signing in, from ?next= or storage: only a path on `origin`. One leading
 * slash not followed by another or a backslash (both mean "another host" to browsers), no
 * backslashes, and no control characters (browsers drop tabs and newlines from URLs, so
 * "/\t/evil.example" would become "//evil.example"). The server applies the same rule.
 */
export function sameSitePath(value: unknown, origin: string): string | null {
  if (typeof value !== "string" || value.length > 2000 || !/^\/(?!\/|\\)/.test(value) || /[\\\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value, origin);
    return url.origin === new URL(origin).origin ? url.pathname + url.search + url.hash : null;
  } catch {
    return null;
  }
}
