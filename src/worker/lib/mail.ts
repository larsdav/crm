import { escapeHtml } from "./util";

/** Send a simple transactional email with a single call-to-action link. */
export async function sendActionEmail(
  env: Env,
  opts: { to: string; subject: string; intro: string; cta: string; url: string; outro?: string },
): Promise<void> {
  const html = `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#111;max-width:520px;margin:auto;padding:24px">
<p>${escapeHtml(opts.intro)}</p>
<p><a href="${escapeHtml(opts.url)}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">${escapeHtml(opts.cta)}</a></p>
<p style="color:#555;font-size:13px">${escapeHtml(opts.outro ?? "If you didn't request this, you can ignore this email.")}</p>
</body></html>`;
  const text = `${opts.intro}\n\n${opts.cta}: ${opts.url}\n\n${opts.outro ?? "If you didn't request this, you can ignore this email."}`;
  await env.EMAIL.send({ from: { email: env.MAIL_FROM, name: "Clearline" }, to: opts.to, subject: opts.subject, html, text });
}

/**
 * Reply-To for an email a rep sends from the CRM. With reply capture on, replies
 * come back through the CRM (alias+r<token>@domain), get logged, and are passed
 * on to the rep; otherwise they go straight to the rep.
 */
export async function replyAddress(
  env: Env,
  workspaceId: string,
  alias: string,
  personId: string,
  user: { id: string; email: string; name: string | null },
): Promise<string | { email: string; name: string }> {
  const token = await env.WORKSPACE.getByName(workspaceId).createReplyToken(personId, user.id);
  return token ? { email: `${alias}+r${token}@${env.INBOUND_DOMAIN}`, name: user.name ?? user.email } : user.email;
}
