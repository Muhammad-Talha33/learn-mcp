import { McpServer } from "@modelcontextprotocol/server";
import { registerNoteTools } from "./tools";

// The factory passed to createMcpHandler. It runs once per request, so each
// request gets its own McpServer and nothing leaks from one caller to another.
// Keep it free of module-level state: anything that must outlive a request
// belongs in a store (KV, D1, Neon or a Durable Object), never in memory.
export function createServer(notes: KVNamespace): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "1.0.0",
  });

  registerNoteTools(server, notes);
  return server;
}
