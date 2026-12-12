import type { CallToolResult, ServerContext } from "@modelcontextprotocol/server";
import { type Tenant, logFields } from "./tenant";
import { type ToolReturn, refusal, toolError } from "./tool-helpers";
import { type LimitCheck, WRITE_LIMIT } from "./user-state";

// The per-user write rate limit (step 11): at most 20 write-tool calls per
// person per minute, counted exactly in their UserState Durable Object.
//
// Every tool that changes something (readOnlyHint: false) is registered with
// its handler wrapped in a WriteLimit, and the check runs first, before the
// role check and before any database work. test/user-state/rate-limit.test.ts
// lists the server's tools and proves every write tool is wrapped.
//
// Why not Cloudflare's rate-limiting binding: its counts are approximate and
// kept per Cloudflare location, so a user whose calls land in two places
// could get past an exact limit. Stockroom asked for an exact per-user limit.

/** Asks the user's object to count one write call. */
export type WriteLimit = <Args>(
  tool: string,
  handler: (args: Args, ctx: ServerContext) => Promise<ToolReturn>,
) => (args: Args, ctx: ServerContext) => Promise<ToolReturn>;

/** The error the model sees: what happened, when to try again, and that retrying sooner won't help. */
export function rateLimited(tool: string, check: Extract<LimitCheck, { allowed: false }>): CallToolResult {
  return refusal(
    `Rate limit reached (429): ${tool} was not run and nothing was changed. You can make at most ${WRITE_LIMIT.calls} changes per minute ` +
      `(tools that write, such as record_stock_movement, add_to_po_draft or create_purchase_order), and the last ${WRITE_LIMIT.calls} were all in the past 60 seconds. ` +
      `Try again in ${check.retryAfterSeconds} seconds (after ${check.retryAt}). Every write before then is refused the same way, so don't retry sooner: ` +
      "tell the user to wait. Tools that only read, such as list_products and list_purchase_orders, still work.",
  );
}

/**
 * Builds the WriteLimit for one request. `check` asks the caller's own
 * UserState object, which the server factory resolved from the verified token.
 */
export function writeLimit(check: () => Promise<LimitCheck>, tenant: Pick<Tenant, "orgId" | "requestId">): WriteLimit {
  return (tool, handler) => async (args, ctx) => {
    let result: LimitCheck;
    try {
      result = await check();
    } catch (error) {
      // Fail closed: if the count can't be checked, the write doesn't run.
      console.error(JSON.stringify({ ...logFields(tenant), tool, event: "rate_limit_unavailable", error: error instanceof Error ? error.name : "unknown" }));
      return toolError(`${tool} was not run: the server couldn't check your rate limit just now. Nothing was changed. Try once more in a few seconds.`);
    }
    if (!result.allowed) {
      console.log(JSON.stringify({ ...logFields(tenant), tool, event: "rate_limited", retry_after_s: result.retryAfterSeconds }));
      return rateLimited(tool, result);
    }
    return handler(args, ctx);
  };
}
