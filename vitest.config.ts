import { writeFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { experimental_readRawConfig } from "wrangler";
import { defineConfig } from "vitest/config";

/**
 * Tests run against a copy of wrangler.jsonc without the Workers AI and
 * Vectorize bindings: those always call Cloudflare, and tests must never hit
 * real (billed) services. AI code paths are tested with injected fakes.
 */
function testWranglerConfig(): string {
  const { rawConfig } = experimental_readRawConfig({ config: path.join(import.meta.dirname, "wrangler.jsonc") });
  const { ai: _ai, vectorize: _vectorize, browser: _browser, env: _env, ...rest } = rawConfig as Record<string, unknown>;
  // The per-IP ceiling is 1,500/min in production; a low one here lets a test reach it quickly.
  // Only requests that carry a client IP count, and tests give each simulated user their own.
  for (const rl of (rest.ratelimits ?? []) as { name: string; simple: { limit: number } }[]) if (rl.name === "RL_IP") rl.simple.limit = 60;
  const out = path.join(import.meta.dirname, ".wrangler.test.json");
  writeFileSync(out, JSON.stringify(rest, null, 2));
  return out;
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  const directoryMigrations = await readD1Migrations(path.join(import.meta.dirname, "migrations-directory"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: testWranglerConfig() },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            TEST_DIRECTORY_MIGRATIONS: directoryMigrations,
            ENVIRONMENT: "test",
            // Google sign-in enabled in tests (token + JWKS endpoints are faked); Microsoft left off.
            GOOGLE_CLIENT_ID: "test-google-client",
            GOOGLE_CLIENT_SECRET: "test-google-secret",
            // Never fetch real company websites from tests; the enrichment tests inject a fake site.
            ENRICHMENT: "off",
            // Sign-in codes are stored as HMACs when this is set (as in production).
            AUTH_PEPPER: "test-pepper-not-secret",
          },
        },
      }),
    ],
    test: {
      include: ["test/**/*.test.ts"],
      setupFiles: ["./test/setup.ts"],
    },
  };
});
