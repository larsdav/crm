/**
 * Pre-launch audit, batch D: input that arrives from outside (forwarded emails, guest names,
 * redirect targets, directory websites, uploads, chat alerts, MCP calls, quote signatures,
 * download names) can't stall the worker, add email headers, redirect off-site, inject links, or
 * get past size limits.
 */
import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { externalLink, httpsOnly, sameSitePath } from "../src/shared/links";
import { publicQuoteDecisionInput } from "../src/shared/extras";
import { parseForwardedParticipants } from "../src/worker/email/inbound";
import { buildChatAlertBody } from "../src/worker/lib/chat-alerts";
import { oneLine, sendMail } from "../src/worker/lib/mail";
import { contentDisposition, safeNextPath } from "../src/worker/lib/net";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;

beforeAll(async () => {
  owner = await signIn(uniqueEmail("input-owner"));
  wid = await createWorkspace(owner, "Input Co");
});

describe("forwarded-header parsing (issue 16)", () => {
  it("stays fast on crafted headers that used to take seconds", () => {
    const evil = [
      `From: ${"a".repeat(4000)}`,
      `To: ${"a@".repeat(2000)}`,
      `Cc: ${" ".repeat(4000)}x`,
      `From: ${"a.".repeat(2000)}@`,
      `To: x@${"a.".repeat(2000)}1`,
    ].join("\n");
    const started = performance.now();
    parseForwardedParticipants(evil.repeat(5));
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("still reads real forwarded headers", () => {
    const people = parseForwardedParticipants(
      ["---------- Forwarded message ---------", "From: Jane Doe <Jane@Acme.com>", "To: bob@example.org, \"Sam Lee\" <sam@lee.io>", "Cc: ops@acme.co.uk."].join("\n"),
    );
    expect(people).toEqual([
      { email: "jane@acme.com", name: "Jane Doe" },
      { email: "bob@example.org", name: null },
      { email: "sam@lee.io", name: "Sam Lee" },
      { email: "ops@acme.co.uk", name: null },
    ]);
  });
});

describe("email headers (issue 24)", () => {
  it("subjects and display names are flattened to one line on every send", async () => {
    const send = vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "m" } as never);
    await sendMail(env, {
      from: { email: "crm@example.org", name: "Evil\r\nBcc: victim@example.org" },
      replyTo: { email: "r@example.org", name: "Line\nTwo" },
      to: "someone@example.org",
      subject: "Hello\r\nBcc: everyone@example.org more",
      text: "Body\nwith lines stays as it is",
    });
    const sent = send.mock.calls[0][0] as { subject: string; from: { name: string }; replyTo: { name: string }; text: string };
    expect(sent.subject).toBe("Hello Bcc: everyone@example.org more");
    expect(sent.from.name).toBe("Evil Bcc: victim@example.org");
    expect(sent.replyTo.name).toBe("Line Two");
    expect(sent.text).toBe("Body\nwith lines stays as it is");
    send.mockRestore();
  });

  it("oneLine trims, collapses and caps", () => {
    expect(oneLine("  a\t\tb  \n c ", 10)).toBe("a b c");
    expect(oneLine("x".repeat(500))).toHaveLength(200);
  });
});

describe("post-sign-in redirects (issue 32)", () => {
  const bad = ["/\t/evil.example", "/\n/evil.example", "/\r/evil.example", "//evil.example", "/\\evil.example", "/x\u007f", "https://evil.example", "javascript:alert(1)"];
  it("the app and the server refuse the same off-site tricks", () => {
    for (const b of bad) {
      expect(sameSitePath(b, ORIGIN), JSON.stringify(b)).toBeNull();
      expect(safeNextPath(b, ORIGIN), JSON.stringify(b)).toBeNull();
    }
    expect(sameSitePath("/w/abc/people?tab=1#x", ORIGIN)).toBe("/w/abc/people?tab=1#x");
    expect(safeNextPath("/w/abc/people?tab=1#x", ORIGIN)).toBe("/w/abc/people?tab=1#x");
  });
});

describe("links to other sites (issue 33)", () => {
  it("only real web addresses get through", () => {
    expect(externalLink("javascript:alert(1)", { allowHttp: true })).toBeNull();
    expect(externalLink("data:text/html,hi", { allowHttp: true })).toBeNull();
    expect(externalLink("https://user:pw@evil.example/", { allowHttp: true })).toBeNull();
    expect(externalLink("https://evil.example/\" onmouseover=x", { allowHttp: true })).toBeNull();
    expect(externalLink("http://localhost/", { allowHttp: true })).toBeNull();
    expect(externalLink("http://plumber.example/", { allowHttp: true })).toBe("http://plumber.example/");
    expect(httpsOnly("http://plumber.example/")).toBeNull();
    expect(httpsOnly("HTTPS://Acme.example/About")).toBe("https://acme.example/About");
  });
});

describe("uploads (issue 34)", () => {
  it("a body sent without a length is counted as it arrives and refused past the limit", async () => {
    const co = (await api(w("/companies"), { body: { name: "Upload Co" }, session: owner })).json;
    const chunk = new Uint8Array(1024 * 1024).fill(65);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (sent >= 12) return ctrl.close();
        sent++;
        ctrl.enqueue(chunk);
      },
    });
    const res = await exports.default.fetch(`${ORIGIN}/api${w(`/companies/${co.id}/attachments`)}`, {
      method: "POST",
      headers: { origin: ORIGIN, cookie: owner.cookie, "content-type": "multipart/form-data; boundary=x" },
      body,
      // @ts-expect-error: needed for a streamed request body
      duplex: "half",
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { detail: string }).detail).toMatch(/too large/i);
    expect(sent).toBeLessThan(12);
  });

  it("normal uploads still work, and non-ASCII names survive the download", async () => {
    const co = (await api(w("/companies"), { body: { name: "Upload Co 2" }, session: owner })).json;
    const form = new FormData();
    form.append("file", new File(["%PDF-1.4 x"], "Angebot Müller – 2027.pdf", { type: "application/pdf" }));
    const up = await exports.default.fetch(`${ORIGIN}/api${w(`/companies/${co.id}/attachments`)}`, { method: "POST", headers: { origin: ORIGIN, cookie: owner.cookie }, body: form });
    expect(up.status).toBe(201);
    const att = (await up.json()) as { id: string };
    const dl = await api(w(`/attachments/${att.id}`), { session: owner });
    expect(dl.headers.get("content-disposition")).toBe(`attachment; filename="Angebot M_ller _ 2027.pdf"; filename*=UTF-8''Angebot%20M%C3%BCller%20%E2%80%93%202027.pdf`);
  });

  it("download names can't break out of the header", () => {
    expect(contentDisposition("inline", 'a"\r\nSet-Cookie: x=1.pdf')).toBe(`inline; filename="a___Set-Cookie: x=1.pdf"; filename*=UTF-8''a___Set-Cookie%3A%20x%3D1.pdf`);
    expect(contentDisposition("attachment", "")).toBe(`attachment; filename="download"; filename*=UTF-8''download`);
  });
});

describe("chat alerts (issue 35)", () => {
  const hostile = { title: "New lead: <!channel> [Pay](https://evil.example)", summary: "*Jo* [click](https://evil.example) <https://evil.example|bank>", fields: [{ label: "Email", value: "<!here>" }] };

  it("Slack: no mentions or disguised links in anything Slack reads as markup", () => {
    const slack = buildChatAlertBody("slack", hostile) as { text: string; blocks: { type: string; text?: { type: string; text: string }; fields?: { text: string }[] }[] };
    // The header block is plain_text, which Slack never parses; everything else is mrkdwn.
    const body = JSON.stringify([slack.text, ...slack.blocks.filter((b) => b.type !== "header")]);
    expect(body).not.toContain("<!channel>");
    expect(body).not.toContain("<!here>");
    expect(body).not.toContain("<https://evil.example|bank>");
  });

  it("Teams: Markdown links and HTML are shown as text; our own bold still works", () => {
    const card = buildChatAlertBody("teams", hostile) as { sections: { activityTitle: string; text: string; facts: { value: string }[] }[] };
    const s = card.sections[0];
    expect(s.text).toContain("*Jo*");
    expect(s.text).toContain("\\[click\\]\\(https://evil.example\\)");
    expect(s.text).not.toMatch(/<https/);
    expect(s.activityTitle).toContain("\\[Pay\\]");
    expect(s.facts[0].value).toBe("&lt;\\!here&gt;");
  });
});

describe("MCP and quote signatures (issue 36)", () => {
  it("MCP only calls real tools: inherited names are unknown, not a crash", async () => {
    const key = (await api(w("/api-keys"), { body: { name: "MCP", role: "member" }, session: owner })).json.key as string;
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const res = await exports.default.fetch(`${ORIGIN}/api${w("/mcp")}`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
      });
      expect(res.status, name).toBe(200);
      const r = (await res.json()) as { error?: { code: number; message: string } };
      expect(r.error?.code, name).toBe(-32602);
    }
  });

  it("a typed signature is a name: not empty, one line, no markup, and needs its type", () => {
    const ok = (data: Record<string, unknown>) => publicQuoteDecisionInput.safeParse({ name: "Ana", ...data }).success;
    expect(ok({ signature_type: "typed", signature_data: "Ana Lima" })).toBe(true);
    expect(ok({ signature_type: "typed", signature_data: "   " })).toBe(false);
    expect(ok({ signature_type: "typed", signature_data: "Ana\nLima" })).toBe(false);
    expect(ok({ signature_type: "typed", signature_data: "<img src=x>" })).toBe(false);
    expect(ok({ signature_type: "typed", signature_data: "x".repeat(201) })).toBe(false);
    expect(ok({ signature_data: "x".repeat(100_000) })).toBe(false);
    expect(ok({ signature_type: "drawn", signature_data: "data:image/png;base64,iVBORw0KGgo=" })).toBe(true);
    expect(ok({})).toBe(true);
  });
});
