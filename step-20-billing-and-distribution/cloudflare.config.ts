import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bindings, defineConfig, exports, triggers } from "cf/config";
import { ENVIRONMENTS, targetForMode } from "./environments.ts";
// The Worker's main module. The cf-worker attribute makes cf bundle it instead
// of running it here, and lets `cf workers types` type ctx.exports from it.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The Worker's configuration for the Cloudflare CLI (cf) and its Vite plugin.
// Step 18 turned step 17's wrangler.jsonc into this file with `cf migrate`.
//
// One file, two Workers. The mode picks which (environments.ts):
//   npm run dev       mode "development"  -> learn-mcp-step-20-dev (local only)
//   npm run deploy    mode "production"   -> learn-mcp-step-20, the one deployed Worker
// Each mode returns a complete configuration, and every resource below comes
// from that mode's row in environments.ts. Step 18's staging Worker is gone:
// steps 19 and 20 have one deployed Worker, deployed only when you ask for it.

/**
 * The local connection string for one Hyperdrive binding, from the
 * git-ignored .env (written by `npm run neon:connector:step13`). Only dev
 * uses it: `cf dev` connects straight to Neon as stockroom_app. Deployed
 * Workers reach Neon only through their Hyperdrive configs.
 */
function localConnectionString(binding: string): string | undefined {
  const file = join(import.meta.dirname, ".env");
  if (!existsSync(file)) return undefined;
  const name = `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match?.[1] === name && match[2]) return match[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return undefined;
}

export default defineConfig(({ mode }) => {
  const target = targetForMode(mode);
  const env = ENVIRONMENTS[target];
  const prefix = env.worker;
  const hyperdrive = (binding: "HYPERDRIVE" | "DEDICATED_DB_1") =>
    bindings.hyperdrive({
      id: env.hyperdrive[binding],
      ...(target === "dev" ? { dev: { connectionString: localConnectionString(binding) } } : {}),
    });

  return {
    worker: {
      name: env.worker,
      // The newest date the test runtime supports: the pinned Vitest plugin's
      // workerd stops at 2026-12-04, and a later date stops every test file
      // from starting. Node.js compatibility is on by default from
      // 2026-08-04, so no nodejs_compat flag is needed.
      compatibilityDate: "2026-12-04",
      entrypoint,

      // Step 17: Workers Logs (every console line, as JSON fields you can
      // query) and Workers traces (automatic spans for fetch, KV, D1, Durable
      // Objects and queue sends, plus our own spans for Postgres and
      // Workflows, src/observability.ts). Sampling is 1 (everything) while
      // traffic is a handful of test calls; lower it before real traffic
      // (OBSERVABILITY.md).
      observability: {
        enabled: true,
        logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
        traces: { enabled: true, headSamplingRate: 1 },
      },

      triggers: [
        // Step 15's events sweeper (every 15 minutes) is off in steps 19 and 20: the
        // Workers Free plan allows 5 cron triggers per account, and steps 15,
        // 16, 17, 18-staging and 18 use them all (cf: code 10072). The sweeper
        // is only a backup for lost event nudges; events still go through the
        // events queue. The scheduled handler and sweepPendingEvents stay in
        // src/, so the cron comes back with this one line:
        // triggers.scheduled({ schedule: "*/15 * * * *" }),
        // Step 12: bulk order imports, then their dead-letter queue.
        triggers.queue({
          name: `${prefix}-order-imports`,
          deadLetterQueue: `${prefix}-order-imports-dlq`,
          maxBatchSize: 5,
          maxBatchTimeout: 5,
          maxConcurrency: 2,
          maxRetries: 3,
        }),
        triggers.queue({ name: `${prefix}-order-imports-dlq`, maxBatchSize: 5, maxBatchTimeout: 5, maxRetries: 3 }),
        // Step 15: event deliveries to webhooks, then their dead-letter queue.
        triggers.queue({
          name: `${prefix}-events`,
          deadLetterQueue: `${prefix}-events-dlq`,
          maxBatchSize: 10,
          maxBatchTimeout: 2,
          maxConcurrency: 2,
          maxRetries: 4,
        }),
        triggers.queue({ name: `${prefix}-events-dlq`, maxBatchSize: 10, maxBatchTimeout: 5, maxRetries: 3 }),
      ],

      env: {
        // Not a secret: this Worker's public URL. Better Auth uses it as the
        // token issuer, and /mcp under it is the audience every token is bound
        // to, so a token issued by another step's server is refused here.
        BETTER_AUTH_URL: bindings.text(env.url),
        // Which embedder turns text into vectors (src/embeddings.ts): the real
        // bge-m3 model through the AI binding. The tests use "test".
        EMBEDDER: bindings.text("workers-ai"),
        // Step 15: how long one events/stream request stays open, and how
        // often it looks for new events, in seconds. The tests set them small.
        EVENTS_STREAM_SECONDS: bindings.text("600"),
        EVENTS_STREAM_POLL_SECONDS: bindings.text("5"),
        // Secrets, set per Worker with `cf workers secrets update` (never in
        // this file): BETTER_AUTH_SECRET and CONFIRMATION_SECRET.
        BETTER_AUTH_SECRET: bindings.secret(),
        CONFIRMATION_SECRET: bindings.secret(),

        // Step 20: billing (src/billing.ts). Stripe in TEST mode only: the
        // server refuses a live key. The two secrets are set by you in your
        // own terminal (npx cf workers secrets update STRIPE_SECRET_KEY /
        // STRIPE_WEBHOOK_SECRET --worker learn-mcp-step-20), never here.
        STRIPE_SECRET_KEY: bindings.secret(),
        STRIPE_WEBHOOK_SECRET: bindings.secret(),
        // The paid plans' Stripe price ids (environments.ts), not secrets.
        STRIPE_PRICE_PRO: bindings.text(env.stripePrices.pro),
        STRIPE_PRICE_TEAM: bindings.text(env.stripePrices.team),
        // The plan of a company that never bought one. The tests set "team",
        // so the suites from earlier steps aren't stopped by the free limit.
        DEFAULT_PLAN: bindings.text("free"),
        // Client ids (or prefixes), comma-separated, that get the limits but
        // no upgrade link: for a listing whose rules forbid selling in the
        // app (DISTRIBUTION.md, the ChatGPT listing setting). "none" = none.
        UPGRADE_LINKS_HIDDEN_FOR: bindings.text("none"),

        // Sign-in data only (Better Auth). Its migrations are in ./migrations,
        // applied with `cf d1 migrations apply <id> --dir migrations`.
        AUTH_DB: bindings.d1(env.d1),
        // Cached company settings and the events doorbells.
        CACHE: bindings.kv(env.kvId ? { id: env.kvId } : {}),
        // Neon through Hyperdrive: the shared-tier database and the dedicated one.
        HYPERDRIVE: hyperdrive("HYPERDRIVE"),
        DEDICATED_DB_1: hyperdrive("DEDICATED_DB_1"),
        // Workers AI, for bge-m3 embeddings (step 8).
        AI: bindings.ai(),
        // Step 16: requests per user per minute on /mcp.
        MCP_RATE_LIMIT: bindings.rateLimit({
          namespace: env.rateLimitNamespace,
          simple: { limit: 240, period: 60 },
        }),
        // Step 11: one UserState object per company and user (drafts, write limit).
        USER_STATE: bindings.durableObject({ worker: env.worker, exportName: "UserState" }),
        // Step 20: one CompanyUsage object per company (org:<orgId>): this
        // month's usage count and a short-lived copy of the plan.
        COMPANY_USAGE: bindings.durableObject({ worker: env.worker, exportName: "CompanyUsage" }),
        // Step 13: the year-end sales report Workflow.
        SALES_REPORTS: bindings.workflow({
          name: `${prefix}-generate-sales-report`,
          worker: env.worker,
          exportName: "GenerateSalesReport",
        }),
        // Producers for the two queues above.
        ORDER_IMPORTS: bindings.queue({ name: `${prefix}-order-imports` }),
        EVENTS: bindings.queue({ name: `${prefix}-events` }),
      },

      exports: {
        // Step 11's Durable Object, on SQLite storage. Its class was created
        // in step 11 and never renamed, so no rename or delete entries.
        UserState: exports.durableObject({ storage: "sqlite" }),
        // Step 20's usage counter, a new class, also on SQLite storage.
        CompanyUsage: exports.durableObject({ storage: "sqlite" }),
        GenerateSalesReport: exports.workflow({ name: `${prefix}-generate-sales-report` }),
      },
    },
  };
});
