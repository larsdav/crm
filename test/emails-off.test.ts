// EMAILS_OFF = "1": the CRM emails nobody but the sign-in link and code.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { dueDigests, sendDigest } from "../src/worker/digest";
import { EmailsOff, emailsOff, requireEmailsOn, sendActionEmail, sendMail } from "../src/worker/lib/mail";
import { createWorkspace, signIn, uniqueEmail } from "./helpers";

function mailEnv(off: boolean) {
  const sent: any[] = [];
  return {
    sent,
    env: { ...env, ...(off ? { EMAILS_OFF: "1" } : {}), EMAIL: { send: async (m: any) => (sent.push(m), { messageId: "x" }) } } as unknown as Env,
  };
}
const message = { from: "no-reply@example.org", to: "someone@example.org", subject: "Hello", text: "Hi" } as any;
const action = { to: "someone@example.org", subject: "Hello", intro: "Hi", cta: "Open", url: "https://crm.test/x" };

describe("email turned off", () => {
  it("only \"1\" turns it off", () => {
    expect(emailsOff(mailEnv(true).env)).toBe(true);
    expect(emailsOff(mailEnv(false).env)).toBe(false);
    expect(emailsOff({ ...env, EMAILS_OFF: "0" } as unknown as Env)).toBe(false);
  });

  it("sendMail refuses everything but the sign-in email", async () => {
    const off = mailEnv(true);
    await expect(sendMail(off.env, message)).rejects.toBeInstanceOf(EmailsOff);
    await expect(sendMail(off.env, message)).rejects.toThrow("Email is turned off for this CRM, so nothing was sent.");
    await sendMail(off.env, message, { signIn: true });
    expect(off.sent).toHaveLength(1);
    const on = mailEnv(false);
    await sendMail(on.env, message);
    expect(on.sent).toHaveLength(1);
  });

  it("notices are dropped, the sign-in link still goes out", async () => {
    const off = mailEnv(true);
    await sendActionEmail(off.env, action);
    expect(off.sent).toEqual([]);
    await sendActionEmail(off.env, { ...action, signIn: true });
    expect(off.sent).toHaveLength(1);
    expect(() => requireEmailsOn(off.env)).toThrow(EmailsOff);
    expect(() => requireEmailsOn(mailEnv(false).env)).not.toThrow();
  });

  it("daily summaries are neither queued nor sent, and the day is not used up", async () => {
    const s = await signIn(uniqueEmail("off"));
    await createWorkspace(s);
    const uid = (await env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(s.email).first<{ id: string }>())!.id;
    const off = mailEnv(true);
    expect(await dueDigests(off.env, Date.parse("2026-12-01T13:30:00Z"))).toEqual([]);
    expect(await sendDigest(off.env, uid, "2026-12-01")).toBe("skipped");
    expect(off.sent).toEqual([]);
    const row = await env.DB.prepare(`SELECT digest_sent_on FROM users WHERE id = ?`).bind(uid).first<{ digest_sent_on: string | null }>();
    expect(row?.digest_sent_on ?? null).not.toBe("2026-12-01");
  });
});
