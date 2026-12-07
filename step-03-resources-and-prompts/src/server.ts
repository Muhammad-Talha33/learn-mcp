import { McpServer } from "@modelcontextprotocol/server";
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
export function createServer(notes: KVNamespace, onNotesChanged: () => void): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "1.0.0",
  });

  registerNoteTools(server, notes, onNotesChanged);
  registerNoteResources(server, notes);
  registerNotePrompts(server);
  return server;
}
