import { Hono } from "hono";
import { z } from "zod";
import { productInput, quoteInput, quotePatch, quoteSettingsInput, type QuoteSettings } from "../../shared/quotes";
import { type AppEnv, type Ctx, jsonBody, parse, parseIfMatch, requireRole, viewerOf, workspaceStub, requirePermission } from "../lib/context";
import { ownsKey } from "../queue";
import { AppError } from "../lib/errors";
import { ensureQuotePdf, PdfUnavailable, quoteFilename, quoteHtml, renderQuotePdfBytes, storeQuotePdf } from "../quote-pdf";
import { replyAddress, requireEmailsOn, sendToContact } from "../lib/mail";
import { takeUserDaily } from "../lib/usage";
import { contentDisposition } from "../lib/net";

/** Price book and quotes, mounted at /api/w/:wid. */
export const quotes = new Hono<AppEnv>();

const stub = (c: Ctx) => workspaceStub(c.env, c.get("membership").workspace_id);
const actor = (c: Ctx) => ({ id: c.get("user").id });
const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const idParam = (c: Ctx, what = "Quote") => {
  const id = c.req.param("id") ?? "";
  if (!ID.test(id)) throw new AppError("not_found", `${what} not found`);
  return id;
};

// ------------------------------------------------------------- price book
quotes.get("/products", async (c) => c.json({ items: await stub(c).listProducts(c.req.query("all") === "1") }));
quotes.post("/products", async (c) => {
  requireRole(c, "admin");
  return c.json(await stub(c).saveProduct(parse(productInput, await jsonBody(c, 20_000))), 201);
});
quotes.put("/products/:id", async (c) => {
  requireRole(c, "admin");
  return c.json(await stub(c).saveProduct(parse(productInput, await jsonBody(c, 20_000)), idParam(c, "Product")));
});
quotes.delete("/products/:id", async (c) => {
  requireRole(c, "admin");
  await stub(c).deleteProduct(idParam(c, "Product"));
  return c.body(null, 204);
});

// ------------------------------------------------------------- settings
quotes.get("/quote-settings", async (c) => c.json(await stub(c).quoteSettings()));
quotes.put("/quote-settings", async (c) => {
  requireRole(c, "admin");
  return c.json(await stub(c).saveQuoteSettings(parse(quoteSettingsInput, await jsonBody(c, 50_000))));
});

// ------------------------------------------------------------- quotes
quotes.get("/quotes", async (c) => {
  const deal = c.req.query("deal_id");
  if (deal && !ID.test(deal)) throw new AppError("validation", "Invalid deal id");
  return c.json({ items: await stub(c).listQuotes(deal, viewerOf(c)) });
});

// Owner-only workspaces: every action on a quote requires access to its deal. Admins skip the check.
const checkQuote = async (c: Ctx, next: () => Promise<void>) => {
  const v = viewerOf(c);
  if (!v.isAdmin) await stub(c).assertQuoteVisible(idParam(c), v);
  await next();
};
quotes.use("/quotes/:id", checkQuote);
quotes.use("/quotes/:id/*", checkQuote);
quotes.post("/quotes", async (c) => {
  requireRole(c, "member");
  const input = parse(quoteInput, await jsonBody(c, 500_000));
  await stub(c).assertVisible("deals", input.deal_id, viewerOf(c));
  return c.json(await stub(c).createQuote(input, actor(c)), 201);
});
quotes.get("/quotes/:id", async (c) => c.json(await stub(c).getQuote(idParam(c))));
quotes.patch("/quotes/:id", async (c) => {
  requireRole(c, "member");
  return c.json(await stub(c).updateQuote(idParam(c), parse(quotePatch, await jsonBody(c, 500_000)), actor(c), parseIfMatch(c)));
});
quotes.post("/quotes/:id/status", async (c) => {
  requireRole(c, "member");
  const { status } = parse(z.object({ status: z.enum(["sent", "accepted", "declined"]) }), await jsonBody(c, 1000));
  return c.json(await stub(c).setQuoteStatus(idParam(c), status, actor(c)));
});
quotes.post("/quotes/:id/duplicate", async (c) => {
  requireRole(c, "member");
  return c.json(await stub(c).duplicateQuote(idParam(c), actor(c)), 201);
});
quotes.post("/quotes/:id/revise", async (c) => {
  requireRole(c, "member");
  return c.json(await stub(c).createQuoteRevision(idParam(c), actor(c)), 201);
});
quotes.get("/quotes/:id/revisions", async (c) => {
  return c.json({ items: await stub(c).listQuoteRevisions(idParam(c)) });
});
quotes.post("/quotes/:id/share", async (c) => {
  requireRole(c, "member");
  const { token, quote } = await stub(c).enableQuoteShare(idParam(c), actor(c));
  const wid = c.get("membership").workspace_id;
  return c.json({ token, url: `${c.env.APP_URL}/q/${wid}/${token}`, quote });
});
quotes.delete("/quotes/:id/share", async (c) => {
  requireRole(c, "member");
  return c.json(await stub(c).disableQuoteShare(idParam(c), actor(c)));
});
quotes.delete("/quotes/:id", async (c) => {
  requireRole(c, "member");
  await requirePermission(c, "delete");
  const key = await stub(c).deleteQuote(idParam(c), actor(c));
  if (key && ownsKey(c.get("membership").workspace_id, key)) await c.env.FILES.delete(key);
  return c.body(null, 204);
});

/**
 * Printable HTML view: works everywhere (Print → Save as PDF), no scripts.
 * Inline styles are the only thing the page's CSP allows.
 */
quotes.get("/quotes/:id/preview", async (c) => {
  const q = (await stub(c).getQuote(idParam(c))) as Record<string, unknown>;
  const html = quoteHtml(q, await stub(c).quoteSettings(), c.get("membership").workspace_name);
  return c.html(html, 200, {
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'",
    "cache-control": "no-store",
  });
});

quotes.get("/quotes/:id/pdf", async (c) => {
  const m = c.get("membership");
  const rl = await c.env.RL_AI.limit({ key: `pdf:${c.get("user").id}` });
  if (!rl.success) throw new AppError("rate_limited", "Too many PDF downloads. Try again in a minute.");
  const pdf = await renderOrExplain(() => ensureQuotePdf(c.env, m.workspace_id, m.workspace_name, idParam(c)));
  const obj = await c.env.FILES.get(pdf.key);
  if (!obj) throw new AppError("not_found", "PDF not found");
  return new Response(obj.body, {
    headers: {
      "content-type": "application/pdf",
      "content-disposition": contentDisposition(c.req.query("inline") === "1" ? "inline" : "attachment", pdf.filename),
      "cache-control": "private, no-store",
    },
  });
});

/** Email the PDF to a person (the deal's contact by default), log it, and mark the quote sent. */
quotes.post("/quotes/:id/send", async (c) => {
  requireRole(c, "member");
  await requirePermission(c, "send_email");
  if (c.get("apiKey")) throw new AppError("forbidden", "Quotes can only be emailed by a signed-in user");
  requireEmailsOn(c.env);
  const input = parse(
    z.object({
      person_id: z.string().regex(ID).optional(),
      subject: z.string().trim().min(1, "Subject is required").max(300),
      message: z.string().trim().min(1, "Message can't be empty").max(20_000),
    }),
    await jsonBody(c, 100_000),
  );
  const user = c.get("user");
  const rl = await c.env.RL_EMAIL.limit({ key: `user:${user.id}` });
  if (!rl.success) throw new AppError("rate_limited", "You're sending a lot of email. Wait a minute and try again.");
  const id = idParam(c);
  const m = c.get("membership");
  // Owner-only workspaces: only a quote on a deal you can see, to a contact you can see.
  const v = viewerOf(c);
  const [q, settings] = (await Promise.all([stub(c).getQuote(id, v), stub(c).quoteSettings()])) as [Record<string, unknown>, QuoteSettings];
  if (q.status === "accepted" || q.status === "declined") throw new AppError("conflict", `This quote was already ${q.status}`);
  const personId = input.person_id ?? (q.deal_person_id as string | null);
  if (!personId) throw new AppError("validation", "Add a contact to the deal, or choose who to send it to");
  const person = (await stub(c).get("people", personId, v)) as { email?: string | null };
  if (!person.email) throw new AppError("validation", "This person has no email address");
  if (!(await takeUserDaily(c.env.DB, user.id, "email"))) {
    throw new AppError("rate_limited", "You've reached today's email limit. It resets at midnight UTC.");
  }
  if (!(await stub(c).reserveDaily("email"))) {
    throw new AppError("rate_limited", "This workspace has reached today's email limit. It resets at midnight UTC.");
  }

  // Render the final (non-draft) PDF and deliver the email before locking the draft, so a PDF outage
  // or blocked/failed send never freezes an unsent draft.
  const finalPreview = q.status === "draft" ? { ...q, status: "sent", sent_at: Date.now() } : q;
  const pdfBytes = await renderOrExplain(() => renderQuotePdfBytes(c.env, finalPreview, settings, m.workspace_name));
  const filename = quoteFilename(finalPreview);

  const fromAddress = `${m.inbound_alias}@${c.env.INBOUND_DOMAIN}`;
  const fromName = user.name ?? user.email;
  const replyTo = await replyAddress(c.env, m.workspace_id, m.inbound_alias, personId, user);
  const sent = await sendToContact(c.env, m.workspace_id, {
    from: { email: fromAddress, name: fromName },
    replyTo,
    to: person.email,
    subject: input.subject,
    text: input.message,
    attachments: [{ disposition: "attachment", filename, type: "application/pdf", content: pdfBytes.slice().buffer }],
  });
  const updated = q.status === "draft" ? ((await stub(c).setQuoteStatus(id, "sent", actor(c), person.email)) as Record<string, unknown>) : q;
  await storeQuotePdf(c.env, m.workspace_id, m.workspace_name, id, updated.version as number, settings, pdfBytes);
  const messageId = (sent as { messageId?: string } | undefined)?.messageId?.replace(/^<|>$/g, "") ?? null;
  await stub(c).logOutboundEmail(
    { person_id: personId, subject: input.subject, body: `${input.message}\n\n[Attached: ${filename}]`, message_id: messageId, from: { email: fromAddress, name: fromName }, to: person.email, reply_to: typeof replyTo === "string" ? replyTo : replyTo.email },
    actor(c),
  );
  return c.json(await stub(c).getQuote(id));
});

async function renderOrExplain<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof PdfUnavailable) throw new AppError("unavailable", err.message);
    if (err instanceof AppError) throw err;
    console.error(JSON.stringify({ level: "error", where: "quote-pdf", error: String(err).slice(0, 300) }));
    throw new AppError("unavailable", "Couldn't create the PDF right now. Try again in a moment, or use Preview → Print.");
  }
}
