import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

// The 2026-07-28 transport puts the protocol version, client info and client
// capabilities on every request (no initialize handshake), and repeats the
// method and tool name in headers so proxies can route without parsing the body.
function greetRequest(id: number, name: string): Request {
  const body = {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name: "greet",
      arguments: { name },
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };

  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A direct fetch() into the Worker has no network layer to add Host, and
      // createMcpHandler refuses requests without one (DNS-rebinding protection).
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "greet",
    },
    body: JSON.stringify(body),
  });
}

interface GreetResponse {
  id: number;
  result: { structuredContent: { greeting: string } };
}

// The handler answers tools/call with plain JSON today (responseMode "auto"),
// but the transport allows a one-event SSE stream too, so read either.
async function readJsonRpc(response: Response): Promise<GreetResponse> {
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text}`);
  if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
    const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
    if (!dataLine) throw new Error(`No data line in SSE response: ${text}`);
    return JSON.parse(dataLine.slice("data:".length)) as GreetResponse;
  }
  return JSON.parse(text) as GreetResponse;
}

describe("greet under concurrency", () => {
  // The first request to reach the Worker loads src/index.ts and its imports
  // (agents, the MCP SDK, zod). That one-off cold start took 0.9-1.7 s here and
  // can pass 5 s on a slower machine, so pay it once, before the test, with its
  // own generous limit. The test below then times only the 20 calls (~100 ms)
  // and keeps the default 5 s timeout, so a real slowdown still fails it.
  beforeAll(async () => {
    const response = await exports.default.fetch(
      new Request("http://localhost/", { headers: { Host: "localhost" } }),
    );
    await response.text(); // a 404 is fine: we only need the module loaded
  }, 30_000);

  it("answers 20 simultaneous calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer-${i + 1}`);

    // Fire all 20 at once, so they overlap inside the same Worker isolate.
    // Each body is read as soon as its response arrives.
    const replies = await Promise.all(
      names.map(async (name, i) => {
        const response = await exports.default.fetch(greetRequest(i + 1, name));
        return { status: response.status, message: await readJsonRpc(response) };
      }),
    );

    for (const [i, { status, message }] of replies.entries()) {
      expect(status).toBe(200);

      // The reply matches its own request id and carries its own name, and no other.
      expect(message.id).toBe(i + 1);
      const greeting = message.result.structuredContent.greeting;
      expect(greeting).toContain(names[i]);
      for (const other of names) {
        if (other !== names[i]) expect(greeting).not.toContain(`${other}!`);
      }
    }
  });
});
