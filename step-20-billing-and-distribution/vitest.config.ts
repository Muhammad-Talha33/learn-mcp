import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { POLICY_SETS, readPolicySet } from "./scripts/policy-sets.ts";
import { type TestDatabase, createTestDatabase } from "./scripts/test-database.ts";

// Created once per run, on the step-13 Neon branch, with every migration
// applied: a shared database and one per dedicated binding.
// test/global-setup.ts drops them when the run ends.
let testDatabase: Promise<TestDatabase> | undefined;
function testDatabaseOnce() {
  testDatabase ??= createTestDatabase().then((db) => {
    process.env.STEP20_TEST_DATABASE_NAMES = db.all.map((each) => each.name).join(",");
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
      // Locally, each Hyperdrive binding connects straight to the database
      // named here. The Worker under test reaches this run's databases as
      // stockroom_app, exactly as the deployed Worker reaches step-13 through
      // Hyperdrive, so row-level security applies to every tool call.
      const hyperdrives = Object.fromEntries(db.all.map((each) => [each.binding, each.connectorUrl]));
      for (const each of db.all) {
        process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${each.binding}`] = each.connectorUrl;
      }
      return {
        config: true,
        // No remote bindings: the AI binding is never called in tests (EMBEDDER
        // is "test" below), so the suite needs no network to Cloudflare and no
        // login, locally or in CI.
        remoteBindings: false,
        miniflare: {
          hyperdrives,
          bindings: {
            // Tests call the Worker at http://localhost, so tokens are issued for that.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // Step 16: the key that seals confirmations (src/confirm.ts), test-only.
            CONFIRMATION_SECRET: "test-only-confirmation-key-not-used-anywhere-else-0123456789",
            // Step 20: Stripe, test-only and fake. No test calls real Stripe:
            // test/billing/ stubs fetch for Checkout and signs its own webhook
            // events with this signing secret.
            STRIPE_SECRET_KEY: "sk_test_fakeKeyForTestsOnly0123456789",
            STRIPE_WEBHOOK_SECRET: "whsec_fakeSigningSecretForTestsOnly0123456789",
            STRIPE_PRICE_PRO: "price_testPro000001",
            STRIPE_PRICE_TEAM: "price_testTeam00001",
            // Companies without a plan row get Team (10,000 units), so the
            // suites from steps 8 to 19 are never stopped by the free limit.
            // test/billing/ gives its own companies the plans it tests.
            DEFAULT_PLAN: "team",
            UPGRADE_LINKS_HIDDEN_FOR: "none",
            // The deterministic test embedder (src/embeddings.ts) instead of Workers AI.
            EMBEDDER: "test",
            // Events (step 15): a push stream open for 3 seconds, looking every
            // half second, so the stream tests finish quickly.
            EVENTS_STREAM_SECONDS: "3",
            EVENTS_STREAM_POLL_SECONDS: "0.5",
            // Test-only: the run's database as the owner, for seeding and for
            // the checks that need the owner (test/mcp.ts). The Worker's own
            // code never reads it.
            TEST_OWNER_DATABASE_URL: db.ownerUrl,
            // The same for each dedicated database, keyed by its binding.
            TEST_OWNER_DATABASE_URLS: JSON.stringify(
              Object.fromEntries(db.all.map((each) => [each.binding, each.ownerUrl])),
            ),
            // The auth SQL, read here in Node and applied inside the Worker
            // runtime by test/apply-migrations.ts, so every run starts from the
            // same schema as the real database.
            TEST_MIGRATIONS: await readD1Migrations("./migrations"),
            // The sample policies (policies/<set>/*.md), read here in Node because
            // the tests run in workerd, which can't read the project's files.
            // The widgets' source files (widgets/**/*.ts and *.tsx), for the
            // checks in test/widgets.test.ts, read here for the same reason.
            TEST_WIDGET_SOURCES: JSON.stringify(widgetSources()),
            TEST_POLICIES: JSON.stringify(Object.fromEntries(POLICY_SETS.map((set) => [set, readPolicySet(set)]))),
            // Step 17: the eval prompts, checked against the real tool list in test/evals/.
            TEST_EVAL_PROMPTS: readFileSync(join(import.meta.dirname, "evals", "prompts.json"), "utf8"),
          },
        },
      };
    }),
  ],
  test: {
    globalSetup: ["./test/global-setup.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
    // Every test that touches Neon makes network round trips, and Neon cold
    // starts over the network sometimes pushed a test past 30 seconds (three
    // separate timeouts in data-matrix, schema and isolation, each passing on
    // re-run). 90 seconds leaves room for a cold start without hiding a hang.
    testTimeout: 90_000,
    // One test file at a time: test/query-check.test.ts holds table locks while
    // it lifts the policies, and the local Hyperdrive proxy drops connections
    // when several files open many at once.
    fileParallelism: false,
    hookTimeout: 120_000,
  },
});
