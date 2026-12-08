import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { expect } from "vitest";

// Helpers shared by the tests that call /mcp with a real token and read or
// seed the run's own Neon database.

export interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

export async function rpc(token: string, method: string, params: Record<string, unknown>, name?: string) {
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": method,
        ...(name ? { "Mcp-Name": name } : {}),
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
    }),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as { result?: unknown; error?: { code: number; message: string } };
}

export async function callTool(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const reply = await rpc(token, "tools/call", { name, arguments: args }, name);
  expect(reply.error).toBeUndefined();
  return reply.result as ToolResult;
}

/** The caller's company id, from whoami. */
export async function orgOf(token: string): Promise<string> {
  return (await callTool(token, "whoami")).structuredContent?.orgId as string;
}

/** Runs SQL directly against the run's test database (not through the tools). */
export async function sql<R extends Record<string, unknown>>(text: string, params: unknown[] = []): Promise<R[]> {
  const client = new Client({ connectionString: env.DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    return (await client.query<R>(text, params)).rows;
  } finally {
    await client.end();
  }
}

/** Copies the demo sales into a company, as `npm run neon:seed:*` does. */
export async function seedCompany(orgId: string): Promise<number> {
  const rows = await sql<{ copied: number }>("SELECT copy_demo_sales($1) AS copied", [orgId]);
  return rows[0]?.copied ?? 0;
}
