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

describe("email turned off, through the routes", () => {
  const ctx = (jobs: Promise<unknown>[]) => ({ waitUntil: (p: Promise<unknown>) => jobs.push(p), passThroughOnException: () => {}, props: {} }) as unknown as ExecutionContext;
  // "development" on a host that isn't localhost: no dev links, no Turnstile, so the real email path runs
  const post = async (e: Env, path: string, body: unknown, jobs: Promise<unknown>[] = [], cookie?: string) => {
    const { app } = await import("../src/worker/app");
    const res = await app.request(`https://crm.example.com/api${path}`, {
      method: "POST",
      headers: { origin: "https://crm.example.com", "content-type": "application/json", "cf-connecting-ip": "198.51.100.77", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    }, e, ctx(jobs));
    await Promise.allSettled(jobs);
    return res;
  };

  it("the sign-in link still goes out, so no one is locked out", async () => {
    const off = mailEnv(true);
    const jobs: Promise<unknown>[] = [];
    const res = await post({ ...off.env, ENVIRONMENT: "development" } as Env, "/auth/magic-link", { email: uniqueEmail("signin") }, jobs);
    expect(res.status).toBe(202);
    expect(off.sent).toHaveLength(1);
    expect(off.sent[0].subject).toBe("Your Clearline sign-in link & code");
  });

  it("an invite is refused before it is made", async () => {
    const s = await signIn(uniqueEmail("inviter"));
    const wid = await createWorkspace(s);
    const off = mailEnv(true);
    const res = await post({ ...off.env, ENVIRONMENT: "development" } as Env, `/w/${wid}/invites`, { email: uniqueEmail("guest"), role: "member" }, [], s.cookie);
    expect(res.status).toBe(422);
    expect(((await res.json()) as { detail?: string }).detail ?? "").toContain("Email is turned off");
    expect(off.sent).toEqual([]);
    expect(await env.DB.prepare(`SELECT count(*) AS n FROM invites WHERE workspace_id = ?`).bind(wid).first<{ n: number }>()).toEqual({ n: 0 });
  });
});
