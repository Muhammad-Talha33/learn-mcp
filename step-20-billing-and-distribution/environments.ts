// Step 20: the two places this server runs, and every resource each one owns.
// cloudflare.config.ts builds one Worker per mode from this table, and the
// scripts (smoke, tenant tier, D1 migrations, evals) read their names, URLs and
// database ids from here too, so nothing is typed twice.
//
//   dev       local only (`npm run dev`, `cf dev`, mode "development", and the
//             tests, mode "test"). Its D1 and KV are local simulations; it
//             reaches the step-13 Neon branch through the connection strings
//             in .env. Never deployed: its name ends in -dev.
//   deployed  learn-mcp-step-20, the ONE deployed Worker: the URL that is
//             graded and that Claude and ChatGPT connect to (mode
//             "production", cf's default for build and deploy).
//
// Step 18 had a staging and a production Worker. Steps 19 and 20 keep only one, so
// there is one D1, one KV namespace and one set of queues to pay for and keep
// in sync. Like steps 14 to 18's staging, it reuses step 13's Neon branch and
// its two Hyperdrive configs, because the free plan's 10 configs are all in use.
//
// None of these ids is a secret: an id only names a resource, and using it
// needs this account's API token.

export type Target = "dev" | "deployed";

export interface Environment {
  /** The Worker's name, and the prefix of its queues and Workflow. */
  worker: string;
  /** The public origin. Better Auth's issuer; /mcp under it is every token's audience. */
  url: string;
  /** The D1 sign-in database. */
  d1: { name: string; id: string };
  /** The KV namespace for caches and settings. dev's is local only. */
  kvId?: string;
  /** Hyperdrive config ids: the shared-tier database, then each dedicated one. */
  hyperdrive: { HYPERDRIVE: string; DEDICATED_DB_1: string };
  /** The rate-limit namespace: a number unique in the account. */
  rateLimitNamespace: string;
  /**
   * Step 20: the Stripe TEST-mode price ids of the paid plans (not secrets:
   * a price id only names a price). PRICE_NOT_SET until you create the
   * products in Stripe's dashboard; upgrade_plan then says payments aren't
   * set up, and nothing else changes.
   */
  stripePrices: { pro: string; team: string };
}

/** Written in place of a Stripe price id until the price exists. */
export const PRICE_NOT_SET = "price_unset";

// Step 13's Hyperdrive configs (steps 13 to 20 share the step-13 Neon branch).
const STEP13_HYPERDRIVE = {
  HYPERDRIVE: "3989c49dc6b54d4c9e589d3ad3d380e6",
  DEDICATED_DB_1: "deaa9d1559164159901758643054bafe",
};

/**
 * Written in place of the real D1 and KV ids until they exist. cf refuses to
 * deploy with them (no database has this id), so a deploy can't go out with a
 * placeholder by mistake; local dev and the tests don't need the real ids.
 */
export const NOT_CREATED_YET = "00000000-0000-4000-8000-0000000020ff";

export const ENVIRONMENTS: Record<Target, Environment> = {
  dev: {
    worker: "learn-mcp-step-20-dev",
    url: "http://localhost:8787",
    // A local-only id: cf dev and local migrations need a UUID, and this
    // database never exists in Cloudflare.
    d1: { name: "learn-mcp-step-20-dev-auth", id: "00000000-0000-4000-8000-000000000020" },
    // Locally each Hyperdrive binding connects straight to the database in
    // .env (CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_*); the ids only
    // have to be well formed.
    hyperdrive: STEP13_HYPERDRIVE,
    rateLimitNamespace: "20000",
    stripePrices: { pro: "price_1UlNryPStlgEj1nkiaiq8uIw", team: "price_1UlNtsPStlgEj1nkXBP8vpPd" },
  },
  deployed: {
    worker: "learn-mcp-step-20",
    url: "https://learn-mcp-step-20.mtalha-dev.workers.dev",
    d1: { name: "learn-mcp-step-20-auth", id: "2c7c8a1b-e2ab-4b04-b5a9-a65b3a471eb6" },
    kvId: "66d7939d82f845bfac97abb147f9d7f7",
    hyperdrive: STEP13_HYPERDRIVE,
    rateLimitNamespace: "20001",
    stripePrices: { pro: "price_1UlNryPStlgEj1nkiaiq8uIw", team: "price_1UlNtsPStlgEj1nkXBP8vpPd" },
  },
};

/**
 * Which environment a cf mode builds. cf picks the mode: `cf dev` defaults to
 * "development", the Vitest integration to "test", `cf build` and `cf deploy`
 * to "production", and commands that only call the API (D1, secrets,
 * deployments) leave it undefined. Any other name (such as "staging", which
 * step 18 had) is a typo now, so it stops the command instead of quietly
 * building the wrong Worker.
 */
export function targetForMode(mode: string | undefined): Target {
  switch (mode) {
    case undefined:
    case "development":
    case "test":
      return "dev";
    case "production":
      return "deployed";
    default:
      throw new Error(`Unknown mode "${mode}". Step 20 has local dev (no --mode, or --mode development) and one deployed Worker (--mode production, which npm run deploy passes).`);
  }
}

/** The deployed Worker, for the scripts. */
export const DEPLOYED = ENVIRONMENTS.deployed;
