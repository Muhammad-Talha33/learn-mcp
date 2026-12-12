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
  // The original table name, so the generated SQL matches migrations/0001.
  AUTH_KEY_TABLE: "jwks",
  BETTER_AUTH_SECRET: "schema-generation-only-not-a-real-secret",
  CONFIRMATION_SECRET: "schema-generation-only-not-a-real-secret",
  MCP_RATE_LIMIT: {} as RateLimit,
  // Not a D1 binding, but Better Auth accepts both, and only the SQL matters here.
  AUTH_DB: new DatabaseSync(":memory:") as unknown as D1Database,
  HYPERDRIVE: {} as Hyperdrive,
  CACHE: {} as KVNamespace,
  USER_STATE: {} as Env["USER_STATE"],
  PO_APPROVALS: {} as Env["PO_APPROVALS"],
});
