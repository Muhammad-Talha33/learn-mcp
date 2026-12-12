import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bindings, defineConfig, exports } from "cf/config";
import { ENVIRONMENTS, targetForMode } from "./environments.ts";
// The Worker's main module. The cf-worker attribute makes cf bundle it instead
// of running it here, and lets `cf workers types` type ctx.exports from it.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The Worker's configuration for the Cloudflare CLI (cf) and its Vite plugin.
//
// One file, three Workers. The mode picks which (environments.ts):
//   npm run dev                 mode "development"  -> learn-mcp-step-21-dev (local only)
//   npm run deploy:staging      mode "staging"      -> learn-mcp-step-21-staging
//   npm run deploy:production   mode "production"   -> learn-mcp-step-21
// Each mode returns a complete configuration, and every resource below comes
// from that mode's row in environments.ts.

/**
 * The local connection string for one Hyperdrive binding, from the
 * git-ignored .env (written by `npm run neon:connector:dev`). Only dev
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
  const hyperdrive = bindings.hyperdrive({
    id: env.hyperdrive,
    ...(target === "dev" ? { dev: { connectionString: localConnectionString("HYPERDRIVE") } } : {}),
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
      // query) and Workers traces (automatic spans for fetch, KV, D1 and Durable
      // Objects, plus our own spans for each tool and each Postgres query, src/observability.ts). Sampling is 1 (everything) while
      // traffic is a handful of test calls; lower it before real traffic
      // (OBSERVABILITY.md).
      observability: {
        enabled: true,
        logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
        traces: { enabled: true, headSamplingRate: 1 },
      },

      // No cron triggers: the Workers Free plan allows 5 per account and
      // earlier steps use them all. The purchase order timers are Workflow
      // waits instead (src/po-workflow.ts), which need no cron.

      env: {
        // Not a secret: this Worker's public URL. Better Auth uses it as the
        // token issuer, and /mcp under it is the audience every token is bound
        // to, so a token issued by another step's server is refused here.
        BETTER_AUTH_URL: bindings.text(env.url),
        // Not a secret: the D1 table holding this environment's token-signing
        // keys (environments.ts). Staging and production share the D1, so each
        // needs its own table: a key is encrypted with its Worker's secret.
        AUTH_KEY_TABLE: bindings.text(env.signingKeyTable),
        // Secrets, set per Worker with `cf workers secrets update` (never in
        // this file): BETTER_AUTH_SECRET and CONFIRMATION_SECRET.
        BETTER_AUTH_SECRET: bindings.secret(),
        CONFIRMATION_SECRET: bindings.secret(),

        // Sign-in data only (Better Auth). Its migrations are in ./migrations,
        // applied with `cf d1 migrations apply <id> --dir migrations`.
        AUTH_DB: bindings.d1(env.d1),
        // The cached company settings.
        CACHE: bindings.kv(env.kvId ? { id: env.kvId } : {}),
        // Neon through Hyperdrive, as stockroom_app (no BYPASSRLS).
        HYPERDRIVE: hyperdrive,
        // Requests per user per minute on /mcp (step 16).
        MCP_RATE_LIMIT: bindings.rateLimit({
          namespace: env.rateLimitNamespace,
          simple: { limit: 240, period: 60 },
        }),
        // Extra 1: one UserState object per company and user (the purchase
        // order draft, the write limit, spent confirmations).
        USER_STATE: bindings.durableObject({ worker: env.worker, exportName: "UserState" }),
        // Extra 2: one PurchaseOrderApproval run per purchase order.
        PO_APPROVALS: bindings.workflow({
          name: `${prefix}-po-approval`,
          worker: env.worker,
          exportName: "PurchaseOrderApproval",
        }),
      },

      exports: {
        UserState: exports.durableObject({ storage: "sqlite" }),
        PurchaseOrderApproval: exports.workflow({ name: `${prefix}-po-approval` }),
      },
    },
  };
});
