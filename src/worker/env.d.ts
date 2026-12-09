// Secrets (set with `wrangler secret put`) and optional settings, not committed to wrangler.jsonc.
interface Env {
  TURNSTILE_SECRET?: string;
  /** Google sign-in: OAuth client (Google Cloud console). Enabled when both are set. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Microsoft sign-in: app registration (Microsoft Entra). Enabled when both are set. */
  MICROSOFT_CLIENT_ID?: string;
  MICROSOFT_CLIENT_SECRET?: string;
  /** "off" disables automatic website lookups (the test runner sets this). */
  ENRICHMENT?: string;
  /** SAM.gov public API key (free, from a SAM.gov account). Turns on federal-contractor lookups. */
  SAM_API_KEY?: string;
  /** Contact address sent to SEC EDGAR with each lookup, as the SEC asks. Defaults to MAIL_FROM. */
  SEC_CONTACT_EMAIL?: string;
  /** Where operational alerts go (backups failing, erasure clean-up stuck). Optional: they're always logged too. */
  OPS_ALERT_EMAIL?: string;
  /** "1": the CRM emails nobody but the sign-in link (src/worker/lib/mail.ts `emailsOff`). */
  EMAILS_OFF?: string;
  /** Secret mixed into stored sign-in code hashes (HMAC key). Any long random string. */
  AUTH_PEPPER?: string;
}
