import { describe, expect, it } from "vitest";
import * as entry from "../src/worker/index";

describe("Worker entry module", () => {
  it("only exports handlers and classes (the Workers runtime refuses to start otherwise)", () => {
    for (const [name, value] of Object.entries(entry)) {
      const ok = typeof value === "function" || (name === "default" && typeof value === "object" && value !== null);
      expect(ok, `export "${name}" is a ${typeof value}`).toBe(true);
    }
  });
});
