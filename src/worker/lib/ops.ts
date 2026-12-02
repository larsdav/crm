import { sendActionEmail } from "./mail";

/**
 * Tell the people running the service that something needs a human (backups failing, erasure
 * clean-up stuck). Always logged at error level (Cloudflare alerts on new error types); also
 * emailed to OPS_ALERT_EMAIL when that variable is set. Never throws.
 */
export async function opsAlert(env: Env, subject: string, detail: Record<string, unknown>): Promise<void> {
  console.error(JSON.stringify({ level: "error", where: "ops-alert", subject, ...detail }));
  if (!env.OPS_ALERT_EMAIL) return;
  try {
    await sendActionEmail(env, {
      to: env.OPS_ALERT_EMAIL,
      subject: `[Clearline ops] ${subject}`,
      intro: `${subject}. Details: ${JSON.stringify(detail).slice(0, 1500)}`,
      cta: "Open the Cloudflare dashboard",
      url: "https://dash.cloudflare.com/",
    });
  } catch (err) {
    console.error(JSON.stringify({ level: "error", where: "ops-alert-email", error: String(err).slice(0, 200) }));
  }
}
