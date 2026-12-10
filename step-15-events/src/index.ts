import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth, mcpResourceUrl } from "./auth";
import { consentPage, invitationPage, selectCompanyPage, signInPage } from "./pages";
import { consumeEvents, sweepPendingEvents } from "./event-consumer";
import { consumeQueue } from "./import-consumer";
import { createServer } from "./server";
import { NoAccessError, logFields, resolveTenant, tenantFrom, toAuthInfo } from "./tenant";
import { TenantDatabaseMissing, databaseFor } from "./tenant-router";

// The handler is created once, when the Worker's isolate starts. It holds no
// request data: for every request it calls the factory below to build a fresh
// McpServer, answers that one request, and throws the server away. That is why
// any copy of this Worker can answer any request.
//
// The factory doesn't receive the Worker's env, so the D1, KV and Hyperdrive
// bindings come from Cloudflare's env import. The caller's tenant arrives in
// ctx.authInfo, which we set per request below after checking the token, so
// every server is built for one caller in one company. Each tool call opens a
// client through Hyperdrive and closes it (src/db.ts); Hyperdrive keeps the
// pooled connections to Neon, so the Worker keeps nothing between requests.
const mcpHandler = createMcpHandler(
  (ctx) => {
    const tenant = tenantFrom(ctx.authInfo);
    // Unreachable through fetch() below, which always passes a verified
    // tenant; this stops a future code path from serving anyone unverified.
    if (!tenant) throw new Error("MCP server built without a verified caller");
    return createServer(env, tenant);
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

// An enterprise company whose own database isn't connected. 503, and never a
// quiet fall back to the shared database.
function unavailable(message: string): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32603, message }, id: null },
    { status: 503 },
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
      // The tenant, once for this request: company and user from the token,
      // membership, role and tier from the database (src/tenant.ts).
      let tenant;
      try {
        tenant = await resolveTenant(claims, env.AUTH_DB, crypto.randomUUID());
      } catch (error) {
        if (error instanceof NoAccessError) return forbidden(error.message);
        throw error;
      }
      // Check the route before serving anything, so an enterprise company
      // with no database gets a clear error rather than failing tool by tool.
      try {
        databaseFor(env, tenant);
      } catch (error) {
        if (!(error instanceof TenantDatabaseMissing)) throw error;
        console.error(JSON.stringify({ ...logFields(tenant), event: "tenant_database_missing", database: tenant.database }));
        return unavailable("Your company's database isn't connected to this server yet. Tell your Stockroom contact; nothing was read or changed.");
      }
      const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
      return mcpHandler.fetch(req, { authInfo: toAuthInfo(token, claims, tenant, resource) });
    },
    { resource },
  );
  return protectedMcp(request);
}

// The UserState Durable Object class (step 11) must be exported from the
// Worker's main module for the USER_STATE binding in wrangler.jsonc to find it.
// It runs in the same Worker as /mcp; only the server's tools call it.
export { UserState } from "./user-state";
// The year-end sales report Workflow (step 13), bound as SALES_REPORTS in wrangler.jsonc.
export { GenerateSalesReport } from "./report-workflow";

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

    // Our sign-in, company picker, consent and invitation pages.
    if (request.method === "GET" && pathname === "/sign-in") return signInPage();
    if (request.method === "GET" && pathname === "/select-company") {
      return selectCompanyPage(request, createAuth(env), env.BETTER_AUTH_SECRET, env.AUTH_DB);
    }
    if (request.method === "GET" && pathname === "/consent") {
      return consentPage(request, createAuth(env), env.BETTER_AUTH_SECRET);
    }
    if (request.method === "GET" && pathname === "/invitation") {
      return invitationPage(request, createAuth(env), env.AUTH_DB);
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

  // The queue consumer (step 12): Cloudflare calls this with batches from the
  // order-imports queue and its dead-letter queue (wrangler.jsonc). It runs in
  // this same Worker, with no MCP request and no token: the company and user
  // come from each message's tenant envelope and are re-checked in D1 before
  // anything is written (src/import-consumer.ts).
  //
  // From step 15 it also consumes the events queue and its dead-letter queue
  // (publishing and webhook delivery, src/event-consumer.ts), told apart by
  // the queue's name.
  async queue(batch, env) {
    if (/-events(-dlq)?$/.test(batch.queue)) await consumeEvents(batch, env);
    else await consumeQueue(batch, env);
  },

  // The events sweeper (step 15), on the cron in wrangler.jsonc: re-sends a
  // publish for any company whose nudge was lost. It reads KV only.
  async scheduled(_controller, env) {
    await sweepPendingEvents(env);
  },
} satisfies ExportedHandler<Env>;
