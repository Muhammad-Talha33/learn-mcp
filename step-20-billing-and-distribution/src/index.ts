import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth, mcpResourceUrl } from "./auth";
import { billingCancelledPage, billingDonePage, consentPage, invitationPage, selectCompanyPage, signInPage } from "./pages";
import { handleStripeWebhook } from "./billing";
import { consumeEvents, sweepPendingEvents } from "./event-consumer";
import { consumeQueue } from "./import-consumer";
import { withSpan } from "./observability";
import { createServer } from "./server";
import { allowedOrigin } from "./origin";
import { CHALLENGE_SCOPES, READ_SCOPE } from "./scopes";
import { NoAccessError, logFields, resolveTenant, tenantFrom, tenantObjectName, toAuthInfo } from "./tenant";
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
  // The handler's own Origin check knows only localhost and this host, which
  // would refuse a browser-based client on claude.ai or chatgpt.com. fetch()
  // below runs our allowlist (src/origin.ts) before any request reaches the
  // handler, so that one check decides, and it is tested in test/security.
  { route: "/mcp", allowedOriginHostnames: "*" },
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

// Too many requests from one user (step 16). 429 with Retry-After, so a
// well-behaved client waits instead of retrying at once.
function tooMany(): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32029, message: "Rate limit reached: too many requests from you in the last minute. Nothing was run. Try again in 60 seconds." }, id: null },
    { status: 429, headers: { "Retry-After": "60" } },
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
 *
 * Step 16: it also requires the stockroom:read scope on every request (a
 * token without it gets 403 insufficient_scope), and the 401 challenge names
 * the scopes a client should ask for. Tools that change something need
 * stockroom:write as well (src/guard.ts).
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
      // Step 16: a per-user request limit, keyed by the verified company and
      // user (never by anything the client sends), so one user's flood can't
      // starve the others. The exact write limit is in UserState.
      const { success } = await env.MCP_RATE_LIMIT.limit({ key: tenantObjectName(tenant) });
      if (!success) {
        console.log(JSON.stringify({ ...logFields(tenant), event: "request_rate_limited" }));
        return tooMany();
      }
      // No passthrough: the user's token is not handed on (src/tenant.ts).
      return mcpHandler.fetch(req, { authInfo: toAuthInfo(claims, tenant, resource) });
    },
    { resource, requiredScopes: [READ_SCOPE], challengeScopes: CHALLENGE_SCOPES },
  );
  return protectedMcp(request);
}

// The UserState Durable Object class (step 11) must be exported from the
// Worker's main module for the USER_STATE binding in cloudflare.config.ts to find it.
// It runs in the same Worker as /mcp; only the server's tools call it.
export { UserState } from "./user-state";
// The year-end sales report Workflow (step 13), bound as SALES_REPORTS in cloudflare.config.ts.
export { GenerateSalesReport } from "./report-workflow";
// Step 20: one CompanyUsage object per company (usage count and cached plan), bound as COMPANY_USAGE.
export { CompanyUsage } from "./usage";

// The Worker's three handlers. The type is written out, not inferred:
// cloudflare.config.ts imports this module to type ctx.exports, and Env is
// built from that config, so an inferred type here would depend on itself.
type StockroomWorker = {
  fetch: ExportedHandlerFetchHandler<Env>;
  // Neither takes the ExecutionContext, so the tests can call them without one.
  queue: (batch: MessageBatch, env: Env) => Promise<void>;
  scheduled: (controller: ScheduledController, env: Env) => Promise<void>;
};

// Export a plain object with a fetch method. Exporting the handler function
// directly would make the runtime treat it as a WorkerEntrypoint class.
const worker: StockroomWorker = {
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

    // Step 20: Stripe's webhook (no token: it is signed by Stripe, and
    // src/billing.ts verifies the signature before reading anything), and the
    // two pages Stripe Checkout sends the user back to.
    if (pathname === "/stripe/webhook") return handleStripeWebhook(request, env);
    if (request.method === "GET" && pathname === "/billing/done") return billingDonePage();
    if (request.method === "GET" && pathname === "/billing/cancelled") return billingCancelledPage();

    // Every /mcp method needs a token (POST, and GET for the change stream),
    // except a browser's CORS preflight, which never carries one. The handler
    // answers that with CORS headers and serves nothing.
    // Step 16: a browser page on another site must not drive /mcp (DNS
    // rebinding and cross-site requests, book lesson 17.8). A request that
    // carries an Origin header must come from this server, Claude, ChatGPT or
    // a local tool such as the MCP Inspector. Server-to-server clients send no
    // Origin and are judged by their token alone.
    if (pathname === "/mcp" && !allowedOrigin(request.headers.get("origin"), env.BETTER_AUTH_URL)) {
      return Response.json(
        { jsonrpc: "2.0", error: { code: -32003, message: "Forbidden: requests from this web origin are not accepted." }, id: null },
        { status: 403 },
      );
    }

    if (pathname === "/mcp" && request.method !== "OPTIONS") {
      return serveMcp(request, env);
    }

    // OPTIONS /mcp, and a 404 for any other path.
    return mcpHandler(request, env, ctx);
  },

  // The queue consumer (step 12): Cloudflare calls this with batches from the
  // order-imports queue and its dead-letter queue (cloudflare.config.ts). It runs in
  // this same Worker, with no MCP request and no token: the company and user
  // come from each message's tenant envelope and are re-checked in D1 before
  // anything is written (src/import-consumer.ts).
  //
  // From step 15 it also consumes the events queue and its dead-letter queue
  // (publishing and webhook delivery, src/event-consumer.ts), told apart by
  // the queue's name.
  //
  // Step 17: each batch runs in a span with the queue's name and size, so its
  // database spans nest under it in the trace. A batch can hold several
  // companies, so the span has no company; the log lines inside carry it.
  async queue(batch, env) {
    await withSpan("queue.consume", { "messaging.destination.name": batch.queue, "messaging.batch.message_count": batch.messages.length }, async () => {
      if (/-events(-dlq)?$/.test(batch.queue)) await consumeEvents(batch, env);
      else await consumeQueue(batch, env);
    });
  },

  // The events sweeper (step 15), on the cron in cloudflare.config.ts: re-sends a
  // publish for any company whose nudge was lost. It reads KV only.
  async scheduled(_controller, env) {
    await sweepPendingEvents(env);
  },
};

export default worker;
