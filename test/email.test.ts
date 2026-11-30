import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../src/worker/index";
import { aliasFromAddress, parseForwardedParticipants } from "../src/worker/email/inbound";
import { api, createWorkspace, type Session, signIn, uniqueEmail } from "./helpers";

let s: Session;
let wid: string;
let inbound: string;

beforeAll(async () => {
  s = await signIn(uniqueEmail("seller"));
  wid = await createWorkspace(s);
  const me = await api("/me", { session: s });
  inbound = me.json.workspaces.find((x: any) => x.id === wid).inbound_address;
});

function message(from: string, to: string, raw: string) {
  let rejected: string | null = null;
  const bytes = new TextEncoder().encode(raw);
  return {
    msg: {
      from,
      to,
      raw: new Response(bytes).body!,
      rawSize: bytes.length,
      headers: new Headers(),
      setReject: (r: string) => {
        rejected = r;
      },
      forward: async () => ({}) as EmailSendResult,
      reply: async () => ({}) as EmailSendResult,
    } as unknown as ForwardableEmailMessage,
    rejected: () => rejected,
  };
}

const eml = (o: { from: string; to: string; cc?: string; subject: string; body: string; id: string }) =>
  [
    `From: ${o.from}`,
    `To: ${o.to}`,
    ...(o.cc ? [`Cc: ${o.cc}`] : []),
    `Subject: ${o.subject}`,
    `Message-ID: <${o.id}>`,
    `Date: Mon, 30 Nov 2026 10:00:00 +0000`,
    `Content-Type: text/plain; charset=utf-8`,
  ].join("\r\n") +
  "\r\n\r\n" +
  o.body;

describe("inbound email capture", () => {
  it("parses the alias out of the forwarding address", () => {
    expect(aliasFromAddress("abcdef1234@example.com", "example.com")).toBe("abcdef1234");
    expect(aliasFromAddress("abcdef1234+deal@example.com", "example.com")).toBe("abcdef1234");
    expect(aliasFromAddress("abcdef1234@other.com", "example.com")).toBeNull();
  });

  it("recovers participants from a forwarded header block", () => {
    const people = parseForwardedParticipants(
      "FYI\n\n---------- Forwarded message ---------\nFrom: Jane Buyer <jane@bigcorp.example>\nDate: Fri\nTo: Me <me@seller.example>\nCc: cfo@bigcorp.example\n",
    );
    expect(people.map((p) => p.email)).toEqual(["jane@bigcorp.example", "me@seller.example", "cfo@bigcorp.example"]);
    expect(people[0].name).toBe("Jane Buyer");
  });

  it("logs a BCC'd email, creating the person and company and linking the open deal", async () => {
    const co = await api(`/w/${wid}/companies`, { body: { name: "Stark", domain: "stark.example" }, session: s });
    const deal = await api(`/w/${wid}/deals`, { body: { name: "Stark expansion", company_id: co.json.id }, session: s });

    const { msg, rejected } = message(
      s.email,
      inbound,
      eml({
        from: s.email,
        to: "Pepper Potts <pepper@stark.example>",
        subject: "Proposal for Q1",
        body: "Hi Pepper, attached is the proposal.",
        id: "proposal-1@seller",
      }),
    );
    await worker.email(msg, env);
    expect(rejected()).toBeNull();

    const people = await api(`/w/${wid}/people?q=pepper`, { session: s });
    expect(people.json.items[0].first_name).toBe("Pepper");
    expect(people.json.items[0].company_id).toBe(co.json.id);

    const tl = await api(`/w/${wid}/deals/${deal.json.id}/timeline`, { session: s });
    const email = tl.json.items.find((a: any) => a.type === "email");
    expect(email.subject).toBe("Proposal for Q1");
    expect(email.direction).toBe("outbound");

    // Same Message-ID again is ignored (idempotent).
    const again = message(s.email, inbound, eml({ from: s.email, to: "pepper@stark.example", subject: "x", body: "x", id: "proposal-1@seller" }));
    await worker.email(again.msg, env);
    const tl2 = await api(`/w/${wid}/deals/${deal.json.id}/timeline`, { session: s });
    expect(tl2.json.items.filter((a: any) => a.type === "email")).toHaveLength(1);
  });

  it("uses the original participants when a member forwards an email", async () => {
    const { msg } = message(
      s.email,
      inbound,
      eml({
        from: s.email,
        to: inbound,
        subject: "Fwd: Pricing question",
        body: "---------- Forwarded message ---------\nFrom: Bruce Wayne <bruce@wayneco.example>\nTo: " + s.email + "\n\nWhat's your pricing?",
        id: "fwd-1@seller",
      }),
    );
    await worker.email(msg, env);
    const people = await api(`/w/${wid}/people?q=bruce`, { session: s });
    expect(people.json.items).toHaveLength(1);
    const tl = await api(`/w/${wid}/people/${people.json.items[0].id}/timeline`, { session: s });
    expect(tl.json.items[0].subject).toBe("Pricing question");
    expect(tl.json.items[0].direction).toBe("inbound");
  });

  it("rejects mail from senders who are not workspace members", async () => {
    const { msg, rejected } = message(
      "spammer@evil.example",
      inbound,
      eml({ from: "spammer@evil.example", to: inbound, subject: "Buy now", body: "spam", id: "spam@evil" }),
    );
    await worker.email(msg, env);
    expect(rejected()).toMatch(/not allowed/);
  });

  it("rejects mail to unknown aliases", async () => {
    const { msg, rejected } = message(s.email, "zzzzzzzzzz@example.com", eml({ from: s.email, to: "x@y.example", subject: "x", body: "x", id: "u@x" }));
    await worker.email(msg, env);
    expect(rejected()).toBe("Unknown address");
  });
});
