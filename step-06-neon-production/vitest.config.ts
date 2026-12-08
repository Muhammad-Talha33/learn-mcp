import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { type TestDatabase, createTestDatabase } from "./scripts/test-database.ts";

// Created once per run, on the step-06-test Neon branch, with every migration
// applied. test/global-setup.ts drops it when the run ends.
let testDatabase: Promise<TestDatabase> | undefined;
function testDatabaseOnce() {
  testDatabase ??= createTestDatabase().then((db) => {
    process.env.STEP06_TEST_DATABASE_NAME = db.name;
    return db;
  });
  return testDatabase;
}

// Runs the tests inside the real Workers runtime (workerd), using the same
// wrangler config as `wrangler dev` and `wrangler deploy`.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const db = await testDatabaseOnce();
      // Locally, a Hyperdrive binding connects straight to the database named
      // here. The Worker under test reaches this run's database as
      // stockroom_app, exactly as the deployed Worker reaches step-06 through
      // Hyperdrive, so row-level security applies to every tool call.
      process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = db.connectorUrl;
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          hyperdrives: { HYPERDRIVE: db.connectorUrl },
          bindings: {
            // Tests call the Worker at http://localhost, so tokens are issued for that.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // Test-only: the run's database as the owner, for seeding and for
            // the checks that need the owner (test/mcp.ts). The Worker's own
            // code never reads it.
            TEST_OWNER_DATABASE_URL: db.ownerUrl,
            // The auth SQL, read here in Node and applied inside the Worker
            // runtime by test/apply-migrations.ts, so every run starts from the
            // same schema as the real database.
            TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          },
        },
      };
    }),
  ],
  test: {
    globalSetup: ["./test/global-setup.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
    // Every test that touches Neon makes a network round trip.
    testTimeout: 30_000,
    // One test file at a time: test/query-check.test.ts holds table locks while
    // it lifts the policies, and the local Hyperdrive proxy drops connections
    // when several files open many at once.
    fileParallelism: false,
    hookTimeout: 120_000,
  },
});
