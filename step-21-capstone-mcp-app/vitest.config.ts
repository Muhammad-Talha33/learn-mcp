import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { type TestDatabase, createTestDatabase } from "./scripts/test-database.ts";

// Created once per run, on the dev Neon branch (CI: a throwaway Postgres),
// with every migration applied. test/global-setup.ts drops it when the run ends.
let testDatabase: Promise<TestDatabase> | undefined;
function testDatabaseOnce() {
  testDatabase ??= createTestDatabase().then((db) => {
    process.env.STEP21_TEST_DATABASE_NAME = db.name;
    return db;
  });
  return testDatabase;
}

/** Every widget source file, keyed by its path under widgets/. */
function widgetSources(): Record<string, string> {
  const root = join(import.meta.dirname, "widgets");
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f));
  return Object.fromEntries(files.map((f) => [f.replaceAll("\\", "/"), readFileSync(join(root, f), "utf8")]));
}

// Runs the tests inside the real Workers runtime (workerd), using the same
// cloudflare.config.ts as `cf dev` and `cf deploy`, in mode "test" (the dev
// Worker's row in environments.ts).
export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const db = await testDatabaseOnce();
      // Locally, the Hyperdrive binding connects straight to this run's
      // database as stockroom_app, exactly as the deployed Worker reaches Neon
      // through Hyperdrive, so row-level security applies to every tool call.
      process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = db.connectorUrl;
      return {
        config: true,
        // No remote bindings: the suite needs no network to Cloudflare and no
        // login, locally or in CI.
        remoteBindings: false,
        miniflare: {
          hyperdrives: { HYPERDRIVE: db.connectorUrl },
          bindings: {
            // Tests call the Worker at http://localhost, so tokens are issued for that.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // The key that seals confirmations (src/confirm.ts), test-only.
            CONFIRMATION_SECRET: "test-only-confirmation-key-not-used-anywhere-else-0123456789",
            // Test-only: the run's database as the owner, for seeding and for
            // the checks that need the owner (test/mcp.ts). The Worker's own
            // code never reads it.
            TEST_OWNER_DATABASE_URL: db.ownerUrl,
            // The auth SQL, read here in Node and applied inside the Worker
            // runtime by test/apply-migrations.ts, so every run starts from the
            // same schema as the real database.
            TEST_MIGRATIONS: await readD1Migrations("./migrations"),
            // The widgets' source files, for the checks in test/widgets.test.ts
            // (workerd can't read the project's files).
            TEST_WIDGET_SOURCES: JSON.stringify(widgetSources()),
          },
        },
      };
    }),
  ],
  test: {
    globalSetup: ["./test/global-setup.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
    // Every test that touches Neon makes network round trips, and a Neon cold
    // start can take several seconds. 90 seconds leaves room for that without
    // hiding a hang.
    testTimeout: 90_000,
    // One test file at a time: the local Hyperdrive proxy drops connections
    // when several files open many at once.
    fileParallelism: false,
    hookTimeout: 120_000,
  },
});
