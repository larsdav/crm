// Secrets (set with `wrangler secret put`) and optional settings, not committed to wrangler.jsonc.
interface Env {
  TURNSTILE_SECRET?: string;
  /** Google sign-in: OAuth client (Google Cloud console). Enabled when both are set. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Microsoft sign-in: app registration (Microsoft Entra). Enabled when both are set. */
  MICROSOFT_CLIENT_ID?: string;
  MICROSOFT_CLIENT_SECRET?: string;
  /** Browser Run, used to render JavaScript-only company websites during enrichment. */
  BROWSER?: Fetcher;
  /** "off" disables automatic website lookups (the test runner sets this). */
  ENRICHMENT?: string;
}
