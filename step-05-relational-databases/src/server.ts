import { McpServer } from "@modelcontextprotocol/server";
import { registerAccountTools } from "./account-tools";
import type { Identity } from "./identity";
import { registerSalesTools } from "./sales-tools";

// The factory passed to createMcpHandler. It runs once per request, so each
// request gets its own McpServer and nothing leaks from one caller to another.
// Keep it free of module-level state: anything that must outlive a request
// belongs in a store (D1 for auth, Neon for business data), never in memory.
//
// From this step the business data is sales, in Neon Postgres. The notes
// tools, note:// resources and summarize_notes prompt from steps 2 to 4 are
// gone, and with them the KV namespace.
//
// `identity` is the verified caller (user, company and current role), built in
// index.ts from the access token before this runs. Everything registered here
// reads the caller from it, never from a tool argument.
export function createServer(authDb: D1Database, databaseUrl: string | undefined, identity: Identity): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-05",
    version: "1.0.0",
  });

  registerAccountTools(server, authDb, identity);
  registerSalesTools(server, databaseUrl, identity);
  return server;
}
