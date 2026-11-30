import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

type Migrations = Parameters<typeof applyD1Migrations>[1];
const e = env as unknown as { TEST_MIGRATIONS: Migrations; TEST_DIRECTORY_MIGRATIONS: Migrations };
await applyD1Migrations(env.DB, e.TEST_MIGRATIONS);
await applyD1Migrations(env.DIRECTORY, e.TEST_DIRECTORY_MIGRATIONS);
