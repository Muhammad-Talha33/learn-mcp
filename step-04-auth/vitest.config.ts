import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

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
          // The auth SQL, read here in Node and applied inside the Worker
          // runtime by test/apply-migrations.ts, so every run starts from the
          // same schema as the real database.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: {
    setupFiles: ["./test/apply-migrations.ts"],
  },
});
