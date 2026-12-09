import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Runs before each test file: brings the local test D1 up to date with
// migrations/. Already-applied migrations are skipped.
const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
await applyD1Migrations(env.AUTH_DB, TEST_MIGRATIONS);
