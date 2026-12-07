import type { ChatAlertEvent } from "../../shared/extras";
import { workspaceStub } from "./context";
import { isSafeOutboundUrl } from "./net";

export interface ChatAlertPayload {
  title: string;
  summary: string;
  fields?: { label: string; value: string }[];
  url?: string;
}

/**
 * Slack mrkdwn treats <...> as links and mentions: a lead named "<!channel>"
 * would ping everyone, and "<https://evil|Invoice>" would show a disguised
 * link. Values from forms and records are escaped; our own *bold* still works.
 */
const slackEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Teams cards render Markdown and some HTML, so a lead named "[Pay here](https://evil)" would be a
 * link. Everything but our own *bold* is escaped.
 */
const teamsEscape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/([\\`_[\]()#!|~])/g, "\\$1");

export function buildChatAlertBody(provider: "slack" | "teams", payload: ChatAlertPayload): Record<string, unknown> {
  if (provider === "slack") {
    payload = { ...payload, summary: slackEscape(payload.summary), fields: payload.fields?.map((f) => ({ label: slackEscape(f.label), value: slackEscape(f.value) })) };
    const blocks: Record<string, unknown>[] = [
      {
        type: "header",
        text: { type: "plain_text", text: payload.title.slice(0, 150), emoji: true },
      },
      {
        type: "section",
        text: { type: "mrkdwn", text: payload.summary.slice(0, 2500) },
      },
    ];
    if (payload.fields?.length) {
      blocks.push({
        type: "section",
        fields: payload.fields.slice(0, 10).map((f) => ({
          type: "mrkdwn",
          text: `*${f.label}*\n${f.value}`,
        })),
      });
    }
    if (payload.url) {
      blocks.push({
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Open in Clearline" },
            url: payload.url,
          },
        ],
      });
    }
    // The fallback text (notifications, previews) is mrkdwn too: escape the title there.
    return { text: `${slackEscape(payload.title)} — ${payload.summary}`, blocks };
  }

  // Microsoft Teams incoming webhook (MessageCard)
  payload = {
    ...payload,
    title: teamsEscape(payload.title),
    summary: teamsEscape(payload.summary),
    fields: payload.fields?.map((f) => ({ label: teamsEscape(f.label), value: teamsEscape(f.value) })),
  };
  return {
    "@type": "MessageCard",
    "@context": "https://schema.org/extensions",
    themeColor: "4F46E5",
    summary: payload.title,
    sections: [
      {
        activityTitle: payload.title,
        text: payload.summary,
        facts: (payload.fields ?? []).slice(0, 10).map((f) => ({ name: f.label, value: f.value })),
      },
    ],
    potentialAction: payload.url
      ? [
          {
            "@type": "OpenUri",
            name: "Open in Clearline",
            targets: [{ os: "default", uri: payload.url }],
          },
        ]
      : undefined,
  };
}

export async function postChatAlert(provider: "slack" | "teams", url: string, payload: ChatAlertPayload): Promise<number> {
  if (!isSafeOutboundUrl(url)) return 0;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Clearline-Alerts/1.0" },
      body: JSON.stringify(buildChatAlertBody(provider, payload)),
      signal: controller.signal,
      // The URL was checked above; a redirect could point anywhere, so none are followed.
      redirect: "manual",
    });
    await res.body?.cancel();
    return res.status;
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

/** Fire all enabled Slack/Teams alerts subscribed to `event` for a workspace. */
export async function dispatchChatAlerts(env: Env, wid: string, event: ChatAlertEvent, payload: ChatAlertPayload): Promise<void> {
  const stub = workspaceStub(env, wid);
  const alerts = (await stub.matchingChatAlerts(event)) as unknown as { id: string; provider: "slack" | "teams"; url: string }[];
  if (!alerts.length) return;
  await Promise.allSettled(
    alerts.map(async (a) => {
      const status = await postChatAlert(a.provider, a.url, payload);
      await stub.recordChatAlertResult(a.id, status);
    }),
  );
}
