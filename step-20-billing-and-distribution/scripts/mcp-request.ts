// The headers and body of one MCP request over Streamable HTTP, as the
// 2026-07-28 spec has a stateless client send it. Used by every script that
// calls /mcp itself (scripts/smoke.ts, scripts/evals-connector.ts), so they
// can't drift from what real clients send.
//
// Mcp-Method always names the method. Mcp-Name names its target, and the spec
// (SEP-2243) requires it for the methods that have one: the tool for
// tools/call, the prompt for prompts/get and the resource's URI for
// resources/read. The SDK refuses a request without it before any handler
// runs, which is how the step 18 smoke test first failed on staging.

export const PROTOCOL_VERSION = "2026-07-28";

/** The value Mcp-Name must carry for this method, or undefined if it takes none. */
export function mcpName(method: string, params: Record<string, unknown>): string | undefined {
  const field = method === "tools/call" || method === "prompts/get" ? "name" : method === "resources/read" ? "uri" : undefined;
  if (!field) return undefined;
  const target = params[field];
  if (typeof target !== "string" || !target) throw new Error(`${method} needs a ${field}.`);
  return target;
}

/** Headers and body for one JSON-RPC request; add Authorization yourself. */
export function mcpRequest(
  method: string,
  params: Record<string, unknown>,
  clientName: string,
): { headers: Record<string, string>; body: string } {
  const name = mcpName(method, params);
  return {
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: clientName, version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  };
}
