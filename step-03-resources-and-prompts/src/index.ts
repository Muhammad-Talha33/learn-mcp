import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// The handler is created once, when the Worker's isolate starts. It holds no
// request data: for every request it calls createServer() to build a fresh
// McpServer, answers that one request, and throws the server away. That is why
// any copy of this Worker can answer any request.
//
// The factory doesn't receive the Worker's env, so the KV binding comes from
// Cloudflare's env import. It is a handle to the shared store, not the notes.
//
// When a tool saves or deletes a note, notify.resourcesChanged() sends
// notifications/resources/list_changed to every subscriptions/listen stream
// open on this handler. The handler lives in one isolate, so only streams that
// reached this same isolate hear it. Under `npm run dev` that is every stream;
// on Cloudflare it is best effort, and a client that misses it re-lists later.
const mcpHandler = createMcpHandler(
  () => createServer(env.NOTES, () => mcpHandler.notify.resourcesChanged()),
  { route: "/mcp" },
);

// Export a plain object with a fetch method. Exporting the handler function
// directly would make Wrangler treat it as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    // Requests to any path other than /mcp get a 404 from the handler.
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
