/**
 * Pre-launch audit, batch F: launch basics. Sign-ups are counted (without personal data),
 * metrics can never break a request, and every contact address is on a domain we control.
 */
import { describe, expect, it, vi } from "vitest";
import { CONTACT } from "../src/shared/contact";
import { countEvent, countSignup } from "../src/worker/lib/metrics";
import { api, signIn, uniqueEmail } from "./helpers";

const fakeEnv = (writeDataPoint: (p: unknown) => void) => ({ METRICS: { writeDataPoint } }) as unknown as Env;
const result = (changes: number) => ({ meta: { changes } }) as unknown as D1Result;

describe("sign-up metrics (issue 7)", () => {
  it("counts a new account once, by method, with no personal data", () => {
    const write = vi.fn();
    countSignup(fakeEnv(write), result(1), "google");
    countSignup(fakeEnv(write), result(0), "google"); // an existing user signing in again
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith({ blobs: ["signup", "google"], doubles: [1], indexes: ["signup"] });
  });

  it("a metrics outage or missing binding never breaks sign-in", () => {
    expect(() =>
      countEvent(
        fakeEnv(() => {
          throw new Error("AE down");
        }),
        "signup",
        "email",
      ),
    ).not.toThrow();
    expect(() => countEvent({} as Env, "workspace_created", "new")).not.toThrow();
  });

  it("signing up and creating a workspace still work end to end", async () => {
    const s = await signIn(uniqueEmail("launch"));
    const res = await api("/workspaces", { body: { name: "Launch Co" }, session: s });
    expect(res.status).toBe(201);
  });
});

describe("contact addresses (issue 5)", () => {
  it("are on our own domain, not one we don't own", () => {
    for (const address of Object.values(CONTACT)) {
      expect(address).toMatch(/^[a-z]+@predigg\.com$/);
    }
  });
});
