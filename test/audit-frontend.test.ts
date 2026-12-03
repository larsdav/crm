/**
 * Pre-launch audit, batch E: the browser can tell us when a page breaks, shared links say
 * whether they're dead or just failed to load, and form errors name the field at fault.
 */
import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/shared/apiError";
import { errorText, fieldErrors, friendly } from "../src/shared/formErrors";
import { publicRetry, unavailableReason } from "../src/shared/publicErrors";
import { MAX_CLIENT_ERROR_BYTES, redactPageUrl } from "../src/worker/routes/client-errors";
import { ORIGIN, signIn, uniqueEmail } from "./helpers";

const report = (body: unknown, headers: Record<string, string> = {}) =>
  exports.default.fetch(`${ORIGIN}/api/client-errors`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", "cf-connecting-ip": "203.0.113.10", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

describe("browser error reports (issue 6, client side)", () => {
  it("accepts a report from a signed-out page and logs it with tokens and emails removed", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await report(
      {
        kind: "error",
        message: "TypeError: x is undefined for jane@acme.example",
        stack: "at QuotePage (app.js:1:2)",
        url: "/q/01J00000000000000000000SG1/secret-share-token-abcdef?x=1#y",
        build: "123",
      },
      { "cf-connecting-ip": "203.0.113.11" },
    );
    expect(res.status).toBe(204);
    const line = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes('"client_error"'));
    log.mockRestore();
    expect(line).toBeDefined();
    const logged = JSON.parse(line!);
    expect(logged).toMatchObject({ type: "client_error", kind: "error", page: "/q/01J00000000000000000000SG1/:token", build: "123" });
    expect(line).not.toContain("secret-share-token");
    expect(line).not.toContain("jane@acme.example");
    expect(logged.message).toContain("<email>");
  });

  it("signed-in pages can report too", async () => {
    const s = await signIn(uniqueEmail("client-err"));
    const res = await exports.default.fetch(`${ORIGIN}/api/client-errors`, {
      method: "POST",
      headers: { origin: ORIGIN, cookie: s.cookie, "content-type": "application/json", "cf-connecting-ip": "203.0.113.12" },
      body: JSON.stringify({ kind: "boundary", message: "boom", url: "/w/x/people" }),
    });
    expect(res.status).toBe(204);
  });

  it("refuses oversized, malformed and cross-site reports", async () => {
    const ip = { "cf-connecting-ip": "203.0.113.13" };
    expect((await report({ kind: "error", message: "x".repeat(MAX_CLIENT_ERROR_BYTES), url: "/" }, ip)).status).toBe(400);
    expect((await report("{not json", ip)).status).toBe(400);
    expect((await report({ kind: "made-up", message: "x", url: "/" }, ip)).status).toBe(422);
    const cross = await report({ kind: "error", message: "x", url: "/" }, { ...ip, origin: "https://evil.example" });
    expect(cross.status).toBe(403);
  });

  it("can't be used to flood the logs from one network", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const statuses: number[] = [];
    for (let i = 0; i < 25; i++) statuses.push((await report({ kind: "error", message: `e${i}`, url: "/" }, { "cf-connecting-ip": "203.0.113.14" })).status);
    log.mockRestore();
    expect(statuses[0]).toBe(204);
    expect(statuses).toContain(429);
  });

  it("redacts the secret part of shared-page addresses", () => {
    expect(redactPageUrl("/f/WID/tok123?utm=1")).toBe("/f/WID/:token");
    expect(redactPageUrl("/book/WID/tok123/extra")).toBe("/book/WID/:token/extra");
    expect(redactPageUrl("/auth/verify/anything")).toBe("/auth/verify");
    expect(redactPageUrl("https://app.example/w/abc/people?q=jane#x")).toBe("/w/abc/people");
  });
});

describe("shared pages: dead link vs failed load (issue 42)", () => {
  it("only a not-found answer means the link is dead", () => {
    expect(unavailableReason(new ApiError(404, "Not found"))).toBe("gone");
    expect(unavailableReason(new ApiError(429, "Slow down"))).toBe("busy");
    expect(unavailableReason(new ApiError(503, "Down"))).toBe("offline");
    expect(unavailableReason(new TypeError("Failed to fetch"))).toBe("offline");
  });

  it("retries a failed load, never a dead link", () => {
    expect(publicRetry(0, new TypeError("Failed to fetch"))).toBe(true);
    expect(publicRetry(2, new TypeError("Failed to fetch"))).toBe(false);
    expect(publicRetry(0, new ApiError(404, "Not found"))).toBe(false);
  });
});

describe("form errors name the field (issue 46)", () => {
  const err = new ApiError(422, "Invalid", [
    { path: "title", message: "Required" },
    { path: "lines.2.quantity", message: "Too big" },
    { path: "timezone", message: "Invalid input" },
  ]);

  it("puts each problem under its field and keeps the rest visible", () => {
    expect(fieldErrors(err, ["title", "lines"], { timezone: "Time zone" })).toEqual({
      title: "This field is required.",
      lines: "Too big",
      _: "Time zone: That value isn't valid.",
    });
  });

  it("a toast names every field at fault, and a dropped connection says so", () => {
    expect(errorText(err, { title: "Title", lines: "Line items" })).toBe("Title: This field is required. Line items: Too big timezone: That value isn't valid.");
    expect(errorText(new TypeError("Failed to fetch"))).toMatch(/connection/);
    expect(fieldErrors(new TypeError("Failed to fetch"), [])._).toMatch(/connection/);
    expect(friendly("String must contain at least 1 character(s)")).toBe("This field is required.");
  });
});
