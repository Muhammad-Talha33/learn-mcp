import { tracing } from "cloudflare:workers";

// Custom spans (step 17), so one tool call can be followed in the Cloudflare
// dashboard (Workers & Pages > learn-mcp-step-18 > Observability > Traces).
//
// Cloudflare traces fetch, KV, D1, Durable Object and queue-send calls by
// itself, but not Postgres through Hyperdrive (pg talks over a TCP socket) and
// not Workflow binding calls. Those are wrapped here, so a trace shows the
// time spent connecting to Neon, inside the tenant's transaction, and starting
// or waking a Workflow, next to the automatic spans.
//
// Attributes hold ids and labels only: the company id, the tool name, whether
// a transaction writes. Never SQL parameters, rows, emails, tokens or secrets
// (the same rule as the log lines, see OBSERVABILITY.md).
//
// When traces are off (tests and `wrangler dev` don't export them), enterSpan
// still runs the work and records nothing, so this costs nothing there.
//
// Trace context is not carried across a queue or into a Workflow by
// Cloudflare today, so background work is linked to the request that started
// it by the requestId in its tenant envelope, which every log line carries.

export type SpanAttributes = Record<string, string | number | boolean | undefined>;

/**
 * Runs `work` inside a span named `name`. The span ends when the work settles;
 * a thrown error is recorded on the span (by class name only, never its
 * message, which can quote row values) and then re-thrown unchanged.
 */
export function withSpan<T>(name: string, attributes: SpanAttributes, work: () => Promise<T>): Promise<T> {
  // Older runtimes (and some test pools) have no tracing API: just do the work.
  if (typeof tracing?.enterSpan !== "function") return work();
  return tracing.enterSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      return await work();
    } catch (error) {
      span.setAttribute("error.type", error instanceof Error ? error.name : "unknown");
      span.setStatus({ code: "error" });
      throw error;
    }
  });
}

/** Milliseconds since `start` (from Date.now()), for the duration on a log line. */
export function elapsed(start: number): number {
  return Math.max(0, Date.now() - start);
}
