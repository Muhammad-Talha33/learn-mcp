import type { CallToolResult, InputRequiredResult, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { DatabaseUnavailableError, Rejected } from "./db";
import { type Tenant, logFields } from "./tenant";

// Small helpers shared by the sales and order tools.

export const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/**
 * What a tool handler may answer: a result, or (step 16) input_required when
 * it needs the user's confirmation first (src/confirm.ts).
 */
export type ToolReturn = CallToolResult | InputRequiredResult;

export function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/**
 * A refusal: the call was not allowed (wrong role, rate limited, not
 * confirmed), as opposed to a failure. Marked in _meta so the audit log
 * records "refused" (src/guard.ts).
 */
export function refusal(text: string): CallToolResult {
  return { ...toolError(text), _meta: { "stockroom/outcome": "refused" } };
}

/** pg's SQLSTATE code, the only part of a database error we ever log. */
function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Wraps a handler so failures reach the model as short, recoverable messages:
 *   - Rejected: the tool's own refusal (for example an unknown product). Its
 *     message was written for the model and names only what the caller sent.
 *   - anything else: a server problem, with a generic message.
 * Logs get the company and request id, the tool name, the error's class and its SQLSTATE code, never the
 * message: a Postgres error message or detail can quote row values (another
 * company's key, a customer's email), and logs must hold no rows (book lesson
 * 19.10). Never the connection string either.
 */
export function recoverable<Args>(
  tenant: Pick<Tenant, "orgId" | "requestId">,
  tool: string,
  handler: (args: Args, ctx: ServerContext) => Promise<ToolReturn>,
) {
  // ctx is passed through (step 16): a confirming tool reads the client's
  // capabilities, requestState and inputResponses from it.
  return async (args: Args, ctx: ServerContext): Promise<ToolReturn> => {
    try {
      return await handler(args, ctx);
    } catch (error) {
      if (error instanceof Rejected) return toolError(error.message);
      console.error(
        JSON.stringify({
          // The company first, as on every log line (see src/tenant.ts).
          ...logFields(tenant),
          tool,
          error: error instanceof Error ? error.name : "unknown",
          code: errorCode(error),
          unavailable: error instanceof DatabaseUnavailableError,
        }),
      );
      return toolError(
        "The sales database didn't answer just now. This is a server problem, not a problem with the input. Try once more; if it fails again, tell the user their sales data is unavailable right now.",
      );
    }
  };
}

export const Cell = z.union([z.string(), z.number(), z.null()]);
export const Rows = z.array(z.record(z.string(), Cell));

/** Turns rows into short text lines for hosts that read only text. */
export function asText(rows: Record<string, unknown>[]): string {
  return rows.map((row) => `- ${Object.entries(row).map(([k, v]) => `${k}: ${String(v)}`).join(", ")}`).join("\n");
}

/** pg hands back numbers, strings and nulls for our queries; anything else becomes text. */
export function cells(rows: Record<string, unknown>[]): Record<string, z.infer<typeof Cell>>[] {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([k, v]) => [k, typeof v === "number" || typeof v === "string" || v === null ? v : String(v)]),
    ),
  );
}

/** The refusal every admin-only tool gives a member: clear, and not worth retrying. */
export function forbidden(tool: string, role: string, what: string): CallToolResult {
  return refusal(
    `Forbidden (403): ${tool} is only for company admins, and your role in this company is "${role}". This is not something a retry will fix. Tell the user that a company admin can ${what}, or can make them an admin.`,
  );
}
