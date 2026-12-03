import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../src/worker/index";
import { replyTokenFromAddress } from "../src/worker/email/inbound";
import { api, createWorkspace, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let member: Session;
let wid: string;
let person: string;
let company: string;
const w = (p: string) => `/w/${wid}${p}`;
const CUSTOMER = "pat@customer.example";

const authOk = (from: string) => `mx.cloudflare.net; dkim=pass header.d=${from.split("@")[1]} header.s=s1; spf=pass smtp.mailfrom=${from}`;
function message(from: string, to: string, raw: string, auth: string | null) {
  let rejected: string | null = null;
  const bytes = new TextEncoder().encode(raw);
  return {
    msg: {
      from,
      to,
      raw: new Response(bytes).body!,
      rawSize: bytes.length,
      headers: new Headers(auth ? { "authentication-results": auth } : {}),
      setReject: (r: string) => void (rejected = r),
      forward: async () => ({}),
      reply: async () => ({}),
    } as unknown as ForwardableEmailMessage,
    rejected: () => rejected,
  };
}
const reply = (to: string, id: string, attachment = false) => {
  const head = [`From: Pat Customer <${CUSTOMER}>`, `To: ${to}`, `Subject: Re: Pricing`, `Message-ID: <${id}>`, `Date: ${new Date(Date.now() + 2000).toUTCString()}`];
  if (!attachment) return [...head, "Content-Type: text/plain; charset=utf-8", "", "Sounds good, let's talk Friday."].join("\r\n");
  return [
    ...head,
    'Content-Type: multipart/mixed; boundary="b1"',
    "",
    "--b1",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Signed copy attached.",
    "--b1",
    'Content-Type: application/pdf; name="signed.pdf"',
    'Content-Disposition: attachment; filename="signed.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    btoa("%PDF-1.4 signed"),
    "--b1--",
  ].join("\r\n");
};
function mailbox() {
  const sent: any[] = [];
  return { sent, env: { ...env, EMAIL: { send: async (m: any) => (sent.push(m), { messageId: "relay" }) } } as unknown as Env };
}
async function sendFromCrm(s: Session) {
  const r = await api(w("/emails"), { body: { person_id: person, subject: "Pricing", body: "Here's our pricing." }, session: s });
  expect(r.status).toBe(201);
  return r.json.metadata.reply_to as string;
}

beforeAll(async () => {
  owner = await signIn(uniqueEmail("replyowner"));
  wid = await createWorkspace(owner, "Replies Co");
  const memberEmail = uniqueEmail("replyrep");
  const inv = await api(w("/invites"), { body: { email: memberEmail, role: "member" }, session: owner });
  member = await signIn(memberEmail);
  await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: member });
  company = (await api(w("/companies"), { body: { name: "Customer Inc", domain: "customer.example" }, session: owner })).json.id;
  person = (await api(w("/people"), { body: { first_name: "Pat", email: CUSTOMER, company_id: company }, session: owner })).json.id;
  await api(w("/deals"), { body: { name: "Customer deal", person_id: person, company_id: company }, session: owner });
});

describe("reply capture", () => {
  it("is off by default: replies go straight to the rep", async () => {
    expect((await api(w("/email-settings"), { session: member })).json).toEqual({
      capture_replies: false,
      track_opens: false,
      track_clicks: false,
    });
    expect(await sendFromCrm(member)).toBe(member.email);
  });

  it("only admins can turn it on", async () => {
    expect((await api(w("/email-settings"), { method: "PUT", body: { capture_replies: true }, session: member })).status).toBe(403);
    expect((await api(w("/email-settings"), { method: "PUT", body: { capture_replies: true }, session: owner })).json).toEqual({
      capture_replies: true,
      track_opens: false,
      track_clicks: false,
    });
  });

  it("logs a verified reply on the person, company and deal, and passes it to the rep", async () => {
    const replyTo = await sendFromCrm(member);
    expect(replyTo).toMatch(/^[a-z0-9]+\+r[0-9a-f]{20}@/);
    expect(replyTokenFromAddress(replyTo)).toMatch(/^[0-9a-f]{20}$/);

    const box = mailbox();
    const m = message(CUSTOMER, replyTo, reply(replyTo, "reply-1@customer.example", true), authOk(CUSTOMER));
    await worker.email!(m.msg, box.env);
    expect(m.rejected()).toBeNull();

    const tl = (await api(w(`/people/${person}/timeline`), { session: owner })).json.items;
    expect(tl[0]).toMatchObject({ type: "email", direction: "inbound", subject: "Re: Pricing", metadata: { captured_reply: true } });
    expect(tl[0].body).toContain("Signed copy attached.");
    const coTl = (await api(w(`/companies/${company}/timeline`), { session: owner })).json.items;
    expect(coTl[0].subject).toBe("Re: Pricing");

    expect(box.sent).toHaveLength(1);
    const relay = box.sent[0];
    expect(relay.to).toBe(member.email);
    expect(relay.replyTo).toEqual({ email: CUSTOMER, name: "Pat Customer" });
    expect(relay.from.name).toBe("Pat Customer via Clearline");
    expect(relay.text).toContain("Logged to their timeline");
    expect(relay.attachments).toHaveLength(1);
    expect(relay.attachments[0]).toMatchObject({ filename: "signed.pdf", type: "application/pdf" });

    // The same message delivered twice is logged once.
    const again = message(CUSTOMER, replyTo, reply(replyTo, "reply-1@customer.example"), authOk(CUSTOMER));
    await worker.email!(again.msg, mailbox().env);
    const after = (await api(w(`/people/${person}/timeline`), { session: owner })).json.items.filter((a: any) => a.subject === "Re: Pricing");
    expect(after).toHaveLength(1);
  });

  it("passes on, but doesn't log, a reply whose sender can't be verified", async () => {
    const replyTo = await sendFromCrm(member);
    const box = mailbox();
    const before = (await api(w(`/people/${person}/timeline`), { session: owner })).json.items.length;
    const m = message(CUSTOMER, replyTo, reply(replyTo, "reply-2@customer.example"), "mx; spf=fail smtp.mailfrom=pat@customer.example");
    await worker.email!(m.msg, box.env);
    expect(m.rejected()).toBeNull();
    expect((await api(w(`/people/${person}/timeline`), { session: owner })).json.items.length).toBe(before);
    expect(box.sent[0].text).toContain("Not logged to the CRM");
  });

  it("rejects replies to tokens that don't exist", async () => {
    const alias = (await sendFromCrm(member)).split("+")[0];
    const forged = `${alias}+r${"ab".repeat(10)}@${env.INBOUND_DOMAIN}`;
    const box = mailbox();
    const m = message(CUSTOMER, forged, reply(forged, "reply-3@customer.example"), authOk(CUSTOMER));
    await worker.email!(m.msg, box.env);
    expect(m.rejected()).toBe("Unknown address");
    expect(box.sent).toEqual([]);
  });

  it("quotes sent to customers use the capture address too", async () => {
    const deal = (await api(w("/deals"), { body: { name: "Quote deal", person_id: person }, session: owner })).json.id;
    const q = (await api(w("/quotes"), { body: { deal_id: deal, lines: [{ name: "Plan", quantity_milli: 1000, unit_price_minor: 1000 }] }, session: owner })).json;
    const sent = await api(w(`/quotes/${q.id}/send`), { body: { subject: "Your quote", message: "Attached." }, session: owner });
    expect(sent.status).toBe(200);
    const tl = (await api(w(`/people/${person}/timeline`), { session: owner })).json.items;
    expect(tl.find((a: any) => a.subject === "Your quote").metadata.reply_to).toMatch(/\+r[0-9a-f]{20}@/);
  });
});
