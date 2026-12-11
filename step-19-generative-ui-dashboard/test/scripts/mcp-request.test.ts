import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { mcpName, mcpRequest } from "../../scripts/mcp-request";
import { connectAs } from "../oauth";

// Step 18: the smoke test and the eval script build their /mcp requests with
// scripts/mcp-request.ts. The first release gate failed because the smoke test
// sent no Mcp-Name on tools/call (the 2026-07-28 spec requires it), so this
// sends the helper's requests to the real Worker.

function send(method: string, params: Record<string, unknown>, token: string, drop?: string): Promise<Response> {
  const { headers, body } = mcpRequest(method, params, "vitest");
  if (drop) delete headers[drop];
  return exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...headers, host: "localhost", authorization: `Bearer ${token}` },
      body,
    }),
  );
}

async function resultOf(response: Response): Promise<{ result?: { structuredContent?: Record<string, unknown> }; error?: unknown }> {
  const text = await response.text();
  const json = text.trimStart().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  return JSON.parse(json) as { result?: { structuredContent?: Record<string, unknown> }; error?: unknown };
}

describe("mcpName", () => {
  it("names the target of the methods that have one, and nothing for the rest", () => {
    expect(mcpName("tools/call", { name: "whoami" })).toBe("whoami");
    expect(mcpName("prompts/get", { name: "weekly-review" })).toBe("weekly-review");
    expect(mcpName("resources/read", { uri: "ui://stockroom/orders.html" })).toBe("ui://stockroom/orders.html");
    expect(mcpName("tools/list", {})).toBeUndefined();
  });

  it("refuses a tools/call without a tool name, rather than sending a request the server would reject", () => {
    expect(() => mcpName("tools/call", {})).toThrow(/name/);
  });
});

describe("requests built by scripts/mcp-request.ts", () => {
  let token: string;
  beforeAll(async () => {
    token = await connectAs("mcp-request-script@example.com");
  }, 30_000);

  it("tools/call reaches the tool, as the smoke test's whoami does", async () => {
    const response = await send("tools/call", { name: "whoami", arguments: {} }, token);
    expect(response.status).toBe(200);
    const reply = await resultOf(response);
    expect(reply.error).toBeUndefined();
    expect(reply.result?.structuredContent?.orgId).toEqual(expect.any(String));
  });

  it("tools/list works with no Mcp-Name, as the eval script sends it", async () => {
    const response = await send("tools/list", {}, token);
    expect(response.status).toBe(200);
    expect((await resultOf(response)).error).toBeUndefined();
  });

  it("the same tools/call without Mcp-Name is refused before the tool runs (why the header is needed)", async () => {
    const response = await send("tools/call", { name: "whoami", arguments: {} }, token, "mcp-name");
    const refused = response.status >= 400 || (await resultOf(response)).error !== undefined;
    expect(refused).toBe(true);
  });
});
