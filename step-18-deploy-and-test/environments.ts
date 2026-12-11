// Step 18: the three places this server runs, and every resource each one
// owns. cloudflare.config.ts builds one Worker per mode from this table, and
// the scripts (smoke, release, tenant tier, Hyperdrive) read their names, URLs
// and database ids from here too, so nothing is typed twice.
//
//   dev         local only (`npm run dev`, `cf dev`, mode "development", and
//               the tests, mode "test"). Its D1 and KV are local simulations;
//               it reaches the step-13 Neon branch through the connection
//               strings in .env. Never deployed: there is no plain deploy
//               script, and its name ends in -dev.
//   staging     learn-mcp-step-18-staging. CI deploys it on every push to main
//               that passes the tests (mode "staging").
//   production  learn-mcp-step-18, the URL that is graded and that Claude and
//               ChatGPT connect to. Released only after your approval in
//               GitHub (mode "production", RELEASE.md).
//
// Staging and production share nothing but the code: separate D1, KV,
// queues, Workflow, rate-limit namespace, secrets, Hyperdrive configs and
// Neon data (production has its own Neon project).
//
// None of these ids is a secret: an id only names a resource, and using it
// needs this account's API token.

export type Target = "dev" | "staging" | "production";

export interface Environment {
  /** The Worker's name, and the prefix of its queues and Workflow. */
  worker: string;
  /** The public origin. Better Auth's issuer; /mcp under it is every token's audience. */
  url: string;
  /** The D1 sign-in database. dev's is local only, so it has no id. */
  d1: { name: string; id?: string };
  /** The KV namespace for caches and settings. dev's is local only. */
  kvId?: string;
  /** Hyperdrive config ids: the shared-tier database, then each dedicated one. */
  hyperdrive: { HYPERDRIVE: string; DEDICATED_DB_1: string };
  /** The rate-limit namespace: a number unique in the account. */
  rateLimitNamespace: string;
}

// Step 13's Hyperdrive configs (steps 13 to 18 share the step-13 Neon branch).
const STEP13_HYPERDRIVE = {
  HYPERDRIVE: "3989c49dc6b54d4c9e589d3ad3d380e6",
  DEDICATED_DB_1: "deaa9d1559164159901758643054bafe",
};

export const ENVIRONMENTS: Record<Target, Environment> = {
  dev: {
    worker: "learn-mcp-step-18-dev",
    url: "http://localhost:8787",
    // A local-only id: cf dev and local migrations need a UUID, and this
    // database never exists in Cloudflare.
    d1: { name: "learn-mcp-step-18-dev-auth", id: "00000000-0000-4000-8000-000000000018" },
    // Locally each Hyperdrive binding connects straight to the database in
    // .env (CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_*); the ids only
    // have to be well formed.
    hyperdrive: STEP13_HYPERDRIVE,
    rateLimitNamespace: "18000",
  },
  staging: {
    worker: "learn-mcp-step-18-staging",
    url: "https://learn-mcp-step-18-staging.mtalha-dev.workers.dev",
    d1: { name: "learn-mcp-step-18-staging-auth", id: "26d38bf6-0493-47f9-b6e0-1033409bdc45" },
    kvId: "6ff49d6e3dbb4d02a374a03db3912189",
    // Staging reuses step 13's Neon branch, like steps 14 to 17, through its
    // two Hyperdrive configs: the free plan's 10 configs are all in use.
    hyperdrive: STEP13_HYPERDRIVE,
    rateLimitNamespace: "18001",
  },
  production: {
    worker: "learn-mcp-step-18",
    url: "https://learn-mcp-step-18.mtalha-dev.workers.dev",
    d1: { name: "learn-mcp-step-18-auth", id: "2f3facc0-868b-489e-98ab-c85d7b15e63b" },
    kvId: "ad508eb8365944d28d30a999a22a18ba",
    // Its own Neon project (learn-mcp-step-18-production) and its own configs.
    hyperdrive: { HYPERDRIVE: "fe6b03be94dc4f1c86fcf49daebf3a00", DEDICATED_DB_1: "e76d44ed968d4e92b0b265f195031ddf" },
    rateLimitNamespace: "18002",
  },
};

/**
 * Which environment a cf mode builds. cf picks the mode: `cf dev` defaults to
 * "development", the Vitest integration to "test", `cf build` and
 * `cf deploy` to "production", and commands that only call the API (D1,
 * secrets, deployments) leave it undefined. Any other name is a typo, so it
 * stops the command instead of quietly building the wrong Worker.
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
      throw new Error(`Unknown mode "${mode}". Use --mode staging or --mode production (or none for local dev).`);
  }
}

/** The deployed environments, by the name the scripts take on the command line. */
export function deployedEnvironment(name: string | undefined): Environment & { target: "staging" | "production" } {
  if (name !== "staging" && name !== "production") {
    throw new Error(`Expected staging or production, got ${name ?? "nothing"}.`);
  }
  return { ...ENVIRONMENTS[name], target: name };
}
