import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// The handler is created once, when the Worker's isolate starts. It holds no
// request data: for every request it calls createServer() to build a fresh
// McpServer, answers that one request, and throws the server away. That is why
// any copy of this Worker can answer any request.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

// Export a plain object with a fetch method. Exporting the handler function
// directly would make Wrangler treat it as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    // Requests to any path other than /mcp get a 404 from the handler.
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
