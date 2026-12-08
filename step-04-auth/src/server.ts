import { McpServer } from "@modelcontextprotocol/server";
import { registerAccountTools } from "./account-tools";
import type { Identity } from "./identity";
import { registerNotePrompts } from "./prompts";
import { registerNoteResources } from "./resources";
import { registerNoteTools } from "./tools";

// The factory passed to createMcpHandler. It runs once per request, so each
// request gets its own McpServer and nothing leaks from one caller to another.
// Keep it free of module-level state: anything that must outlive a request
// belongs in a store (KV, D1, Neon or a Durable Object), never in memory.
//
// The same notes are reachable three ways: tools (the model chooses),
// note://{id} resources (the app or user chooses) and the summarize_notes
// prompt (the user chooses).
//
// `identity` is the verified caller (user, company and current role), built in
// index.ts from the access token before this runs. Everything registered here
// reads the caller from it, never from a tool argument.
export function createServer(
  notes: KVNamespace,
  authDb: D1Database,
  onNotesChanged: () => void,
  identity: Identity,
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "1.0.0",
  });

  // One owner for the tools and the resources, so both use the same
  // org:<orgId>:user:<userId>:note: prefix.
  const owner = { orgId: identity.orgId, userId: identity.userId };

  registerAccountTools(server, authDb, identity);
  registerNoteTools(server, notes, owner, onNotesChanged);
  registerNoteResources(server, notes, owner);
  registerNotePrompts(server);
  return server;
}
