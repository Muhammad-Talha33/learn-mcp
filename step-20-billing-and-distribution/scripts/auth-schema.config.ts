// Used only by Better Auth's CLI (`npm run auth:generate`) to turn our plugin
// list into SQL. It never runs in the Worker.
//
// The CLI writes the SQL needed to bring a database up to date, so it has to
// look at one. D1 is SQLite, so we hand it an empty in-memory SQLite database
// (built into Node), and it writes the CREATE TABLE statements for everything.
// The other values are placeholders: generating a schema doesn't use them.
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "../src/auth";

export const auth = createAuth({
  BETTER_AUTH_URL: "http://localhost:8787",
  BETTER_AUTH_SECRET: "schema-generation-only-not-a-real-secret",
  CONFIRMATION_SECRET: "schema-generation-only-not-a-real-secret",
  MCP_RATE_LIMIT: {} as RateLimit,
  // Not a D1 binding, but Better Auth accepts both, and only the SQL matters here.
  AUTH_DB: new DatabaseSync(":memory:") as unknown as D1Database,
  HYPERDRIVE: {} as Hyperdrive,
  DEDICATED_DB_1: {} as Hyperdrive,
  CACHE: {} as KVNamespace,
  AI: {} as Ai,
  USER_STATE: {} as Env["USER_STATE"],
  ORDER_IMPORTS: {} as Queue,
  SALES_REPORTS: {} as Env["SALES_REPORTS"],
  EVENTS: {} as Queue,
  EMBEDDER: "workers-ai",
  EVENTS_STREAM_SECONDS: "600",
  EVENTS_STREAM_POLL_SECONDS: "5",
  // Step 20: billing. Placeholders, never used to generate the auth schema.
  COMPANY_USAGE: {} as Env["COMPANY_USAGE"],
  STRIPE_SECRET_KEY: "",
  STRIPE_WEBHOOK_SECRET: "",
  STRIPE_PRICE_PRO: "price_unset",
  STRIPE_PRICE_TEAM: "price_unset",
  DEFAULT_PLAN: "free",
  UPGRADE_LINKS_HIDDEN_FOR: "none",
});
