import { McpServer } from "@modelcontextprotocol/server";
import { registerAccountTools } from "./account-tools";
import type { Identity } from "./identity";
import { registerOrderTools } from "./order-tools";
import { registerSalesTools } from "./sales-tools";

// The factory passed to createMcpHandler. It runs once per request, so each
// request gets its own McpServer and nothing leaks from one caller to another.
// Keep it free of module-level state: anything that must outlive a request
// belongs in a store (D1 for auth, Neon for business data), never in memory.
//
// The business data is sales, in Neon Postgres, reached through the
// Hyperdrive binding (step 6). The read-only sales tools come from step 5; the
// order tools (list, summarize, create) are new in this step.
//
// `identity` is the verified caller (user, company and current role), built in
// index.ts from the access token before this runs. Everything registered here
// reads the caller from it, never from a tool argument.
export function createServer(authDb: D1Database, db: Hyperdrive, identity: Identity): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "1.0.0",
  });

  registerAccountTools(server, authDb, identity);
  registerSalesTools(server, db, identity);
  registerOrderTools(server, db, identity);
  return server;
}
