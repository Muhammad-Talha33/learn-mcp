import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth, mcpResourceUrl } from "./auth";
import { NoAccessError, identityFrom, resolveIdentity, toAuthInfo } from "./identity";
import { consentPage, signInPage } from "./pages";
import { createServer } from "./server";

// The handler is created once, when the Worker's isolate starts. It holds no
// request data: for every request it calls the factory below to build a fresh
// McpServer, answers that one request, and throws the server away. That is why
// any copy of this Worker can answer any request.
//
// The factory doesn't receive the Worker's env, so the KV binding comes from
// Cloudflare's env import. It is a handle to the shared store, not the notes.
// The caller's identity arrives in ctx.authInfo, which we set per request
// below after checking the token, so every server is built for one caller.
//
// When a tool saves or deletes a note, notify.resourcesChanged() sends
// notifications/resources/list_changed to every subscriptions/listen stream
// open on this handler. The handler lives in one isolate, so only streams that
// reached this same isolate hear it. Under `npm run dev` that is every stream;
// on Cloudflare it is best effort, and a client that misses it re-lists later.
const mcpHandler = createMcpHandler(
  (ctx) => {
    const identity = identityFrom(ctx.authInfo);
    // Unreachable through fetch() below, which always passes a verified
    // identity; this stops a future code path from serving anyone unverified.
    if (!identity) throw new Error("MCP server built without a verified caller");
    return createServer(env.NOTES, env.AUTH_DB, () => mcpHandler.notify.resourcesChanged(), identity);
  },
  { route: "/mcp" },
);

// A JSON-RPC error for a valid token that still can't be used (for example the
// user was removed from the company). 403, not 401: signing in again with the
// same account wouldn't help, so the client shouldn't start a new OAuth flow.
function forbidden(message: string): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32003, message }, id: null },
    { status: 403 },
  );
}

/**
 * /mcp, protected. requireMcpAuth checks the bearer token's signature (against
 * our own keys, in-process), issuer, audience (this server's /mcp URL, so a
 * token made for anything else is refused) and expiry. With no token, or a bad
 * one, it answers 401 with a WWW-Authenticate header whose resource_metadata
 * points at /.well-known/oauth-protected-resource: that's how Claude and
 * ChatGPT discover where to sign the user in.
 */
async function serveMcp(request: Request, env: Env): Promise<Response> {
  const auth = createAuth(env);
  const resource = mcpResourceUrl(env);
  const protectedMcp = requireMcpAuth(
    auth,
    async (req, claims) => {
      let identity;
      try {
        identity = await resolveIdentity(claims, env.AUTH_DB);
      } catch (error) {
        if (error instanceof NoAccessError) return forbidden(error.message);
        throw error;
      }
      const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
      return mcpHandler.fetch(req, { authInfo: toAuthInfo(token, claims, identity, resource) });
    },
    { resource },
  );
  return protectedMcp(request);
}

// Export a plain object with a fetch method. Exporting the handler function
// directly would make Wrangler treat it as a WorkerEntrypoint class.
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    // Better Auth: its API under /api/auth, and the discovery documents
    // clients look for at the root (/.well-known/oauth-protected-resource,
    // /.well-known/oauth-authorization-server and /.well-known/openid-configuration).
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return createAuth(env).handler(request);
    }

    // Our sign-in and consent pages.
    if (request.method === "GET" && pathname === "/sign-in") return signInPage();
    if (request.method === "GET" && pathname === "/consent") {
      return consentPage(request, createAuth(env), env.BETTER_AUTH_SECRET);
    }

    // Every /mcp method needs a token (POST, and GET for the change stream),
    // except a browser's CORS preflight, which never carries one. The handler
    // answers that with CORS headers and serves nothing.
    if (pathname === "/mcp" && request.method !== "OPTIONS") {
      return serveMcp(request, env);
    }

    // OPTIONS /mcp, and a 404 for any other path.
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
