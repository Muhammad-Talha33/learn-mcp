import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { createTestDatabase } from "./scripts/test-database.ts";

// Created once per run, on the step-05-test Neon branch, with every migration
// applied. test/global-setup.ts drops it when the run ends.
let testDatabase: Promise<{ name: string; url: string }> | undefined;
function testDatabaseOnce() {
  testDatabase ??= createTestDatabase().then((db) => {
    process.env.STEP05_TEST_DATABASE_NAME = db.name;
    return db;
  });
  return testDatabase;
}

// Runs the tests inside the real Workers runtime (workerd), using the same
// wrangler config as `wrangler dev` and `wrangler deploy`.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Tests call the Worker at http://localhost, so tokens are issued for that.
          BETTER_AUTH_URL: "http://localhost",
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          // The Worker under test reads this run's own database, never the
          // dev or step-05 branch.
          DATABASE_URL: (await testDatabaseOnce()).url,
          // The auth SQL, read here in Node and applied inside the Worker
          // runtime by test/apply-migrations.ts, so every run starts from the
          // same schema as the real database.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: {
    globalSetup: ["./test/global-setup.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
    // Every test that touches Neon makes a network round trip.
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
