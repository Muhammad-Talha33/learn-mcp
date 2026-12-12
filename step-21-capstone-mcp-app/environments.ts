// Step 21: the three places Stockroom Inventory runs, and every resource each
// one owns. cloudflare.config.ts builds one Worker per mode from this table,
// and the scripts (smoke, first deploy, D1 migrations) read their names, URLs
// and ids from here too, so nothing is typed twice.
//
//   dev         local only (`npm run dev`, mode "development", and the tests,
//               mode "test"). Its D1 and KV are local simulations; it reaches
//               the dev branch of the learn-mcp-step-21 Neon project through
//               the connection string in .env. Never deployed.
//   staging     learn-mcp-step-21-staging (mode "staging"): the main branch
//               of the learn-mcp-step-21 Neon project. Deployed first, tested,
//               then the same code goes to production.
//   production  learn-mcp-step-21 (mode "production"): its own Neon project,
//               learn-mcp-step-21-production. The URL Claude and ChatGPT
//               connect to, and the one that is graded.
//
// Staging and production share one D1 sign-in database (the free plan's 10 D1
// databases are all in use; a known limit in NOTES.md). Users and companies
// are shared, so one account works in both, but tokens never cross: Better
// Auth issues tokens for each Worker's own URL (/mcp refuses one made for the
// other), and each environment signs them with its own key, kept in its own
// table (signingKeyTable) and encrypted with its own BETTER_AUTH_SECRET.
// One shared key table broke staging: it found production's key, which its
// own secret can't decrypt.
//
// None of these ids is a secret: an id only names a resource, and using it
// needs this account's API token.

export type Target = "dev" | "staging" | "production";

export interface Environment {
  /** The Worker's name, and the prefix of its Workflow. */
  worker: string;
  /** The public origin. Better Auth's issuer; /mcp under it is every token's audience. */
  url: string;
  /** The D1 sign-in database. */
  d1: { name: string; id: string };
  /** The KV namespace for the settings cache. dev's is local only. */
  kvId?: string;
  /** The Hyperdrive config id (Neon as stockroom_app, query caching off). */
  hyperdrive: string;
  /** The rate-limit namespace: a number unique in the account. */
  rateLimitNamespace: string;
  /**
   * The D1 table that holds this environment's token-signing keys. One per
   * environment, because the shared D1 would otherwise hand one Worker a key
   * encrypted with another Worker's secret (migrations/0003).
   */
  signingKeyTable: SigningKeyTable;
}

/** The only signing-key tables there are (migrations/0001 and 0003). */
export const SIGNING_KEY_TABLES = ["jwks", "jwks_staging", "jwks_dev"] as const;
export type SigningKeyTable = (typeof SIGNING_KEY_TABLES)[number];

/**
 * Written in place of a real id until the resource exists. cf refuses to
 * deploy with it (nothing has this id), so a deploy can't go out with a
 * placeholder by mistake; local dev and the tests don't need the real ids.
 */
export const NOT_CREATED_YET = "00000000-0000-4000-8000-0000000021ff";
const HYPERDRIVE_NOT_CREATED_YET = NOT_CREATED_YET.replaceAll("-", "");

/** The sign-in database staging and production share. */
const SHARED_D1 = { name: "learn-mcp-step-21-auth", id: "b32ffa15-7467-486e-ab8f-98aee39b2cd8" };

export const ENVIRONMENTS: Record<Target, Environment> = {
  dev: {
    worker: "learn-mcp-step-21-dev",
    url: "http://localhost:8787",
    // A local-only id: cf dev and local migrations need a UUID, and this
    // database never exists in Cloudflare.
    d1: { name: "learn-mcp-step-21-dev-auth", id: "00000000-0000-4000-8000-000000000021" },
    // Locally the binding connects straight to the dev branch through
    // CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env; the
    // id only has to be well formed.
    hyperdrive: HYPERDRIVE_NOT_CREATED_YET,
    rateLimitNamespace: "21000",
    signingKeyTable: "jwks_dev",
  },
  staging: {
    worker: "learn-mcp-step-21-staging",
    url: "https://learn-mcp-step-21-staging.mtalha-dev.workers.dev",
    d1: SHARED_D1,
    kvId: "adb1dcc9c8bd4bed888fb5d8071bb364",
    // learn-mcp-step-21-staging (npm run hyperdrive:create -- staging), caching off.
    hyperdrive: "d87c3c1d7f1246fdb620a01b1c38aa52",
    rateLimitNamespace: "21002",
    signingKeyTable: "jwks_staging",
  },
  production: {
    worker: "learn-mcp-step-21",
    url: "https://learn-mcp-step-21.mtalha-dev.workers.dev",
    d1: SHARED_D1,
    kvId: "cb59df0715484dfc9a8cde8679efcd37",
    // learn-mcp-step-21 (npm run hyperdrive:create -- production), caching off.
    hyperdrive: "403f130324c04225912cf1b8067620be",
    rateLimitNamespace: "21001",
    // The original table: production keeps the key it already signs with.
    signingKeyTable: "jwks",
  },
};

/** True while a deployed environment still has a placeholder id. */
export function missingIds(target: Exclude<Target, "dev">): string[] {
  const env = ENVIRONMENTS[target];
  const missing: string[] = [];
  if (env.d1.id === NOT_CREATED_YET) missing.push("D1");
  if (!env.kvId || env.kvId === HYPERDRIVE_NOT_CREATED_YET) missing.push("KV");
  if (env.hyperdrive === HYPERDRIVE_NOT_CREATED_YET) missing.push("Hyperdrive");
  return missing;
}

/**
 * Which environment a cf mode builds. cf picks the mode: `cf dev` defaults to
 * "development", the Vitest integration to "test", `cf build` and `cf deploy`
 * to "production", and commands that only call the API (D1, secrets,
 * deployments) leave it undefined. "staging" must be passed (--mode staging,
 * which npm run deploy:staging does). Any other name stops the command
 * instead of quietly building the wrong Worker.
 */
export function targetForMode(mode: string | undefined): Target {
  switch (mode) {
    case undefined:
    case "development":
    case "test":
      return "dev";
    case "staging":
      return "staging";
    case "production":
      return "production";
    default:
      throw new Error(`Unknown mode "${mode}". Use no --mode (local dev), --mode staging or --mode production.`);
  }
}

/** The production Worker, for the scripts. */
export const DEPLOYED = ENVIRONMENTS.production;
