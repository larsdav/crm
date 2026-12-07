/**
 * Pure constants and template rendering shared between browser and Worker.
 * Kept Zod-free so the browser never pulls Zod into its bundle.
 */

export const TAG_COLORS = ["slate", "indigo", "emerald", "amber", "rose", "sky", "violet"] as const;
export type TagColor = (typeof TAG_COLORS)[number];

export const CHAT_ALERT_EVENTS = ["deal_won", "quote_accepted", "lead_submitted", "booking_created"] as const;
export type ChatAlertEvent = (typeof CHAT_ALERT_EVENTS)[number];

/** Substitute {{variable}} tokens safely in email templates. */
export function renderEmailTemplate(template: string, vars: Record<string, string | null | undefined>): string {
  return template.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_m, key: string) => {
    const val = vars[key.toLowerCase()];
    return val != null ? String(val) : "";
  });
}
