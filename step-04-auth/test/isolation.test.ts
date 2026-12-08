import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connectAs, connectAsMemberOf } from "./oauth";

// Tenant isolation for the notes, and the admin-only tool. Three people:
//   Asma   - admin of her own company (created at her first sign-in)
//   Bilal  - a plain member of Asma's company
//   Chen   - admin of a different company
// Each gets a real access token through the OAuth flow.

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

async function rpc(token: string, method: string, params: Record<string, unknown>, name?: string) {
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

async function callTool(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const reply = await rpc(token, "tools/call", { name, arguments: args }, name);
  expect(reply.error).toBeUndefined();
  return reply.result as ToolResult;
}

let asma = "";
let bilal = "";
let chen = "";
let asmaNoteId = "";

beforeAll(async () => {
  asma = await connectAs("asma@example.com");
  const asmaOrg = (await callTool(asma, "whoami")).structuredContent?.orgId as string;
  bilal = await connectAsMemberOf(asmaOrg, "bilal@example.com");
  chen = await connectAs("chen@example.com");

  const created = await callTool(asma, "create_note", {
    title: "Call with Karachi Foods",
    body: "Wants the new price list by Friday.",
    category: "call",
  });
  asmaNoteId = (created.structuredContent as { id: string }).id;
}, 60_000);

describe("each user sees only their own notes", () => {
  it("stores the note under org:<orgId>:user:<userId>:note:<noteId>", async () => {
    const me = (await callTool(asma, "whoami")).structuredContent as { orgId: string; userId: string };
    const stored = await env.NOTES.get(`org:${me.orgId}:user:${me.userId}:note:${asmaNoteId}`);
    expect(stored).toContain("Karachi Foods");
  });

  it.each([
    ["a member of the same company", () => bilal],
    ["a user in another company", () => chen],
  ])("%s can't read, list or delete it", async (_who, token) => {
    const get = await callTool(token(), "get_note", { id: asmaNoteId });
    expect(get.isError).toBe(true);
    expect(get.content[0]?.text).toContain("No note has the id");

    const list = await callTool(token(), "list_notes");
    expect(JSON.stringify(list.structuredContent)).not.toContain(asmaNoteId);

    const del = await callTool(token(), "delete_note", { id: asmaNoteId });
    expect(del.isError).toBe(true);

    // Still there for Asma.
    const mine = await callTool(asma, "get_note", { id: asmaNoteId });
    expect(mine.isError ?? false).toBe(false);
  });

  it("scopes the note:// resources the same way", async () => {
    const asmaList = (await rpc(asma, "resources/list", {})).result as { resources: { uri: string }[] };
    expect(asmaList.resources.map((r) => r.uri)).toContain(`note://${asmaNoteId}`);

    const bilalList = (await rpc(bilal, "resources/list", {})).result as { resources: { uri: string }[] };
    expect(bilalList.resources.map((r) => r.uri)).not.toContain(`note://${asmaNoteId}`);

    const read = await rpc(chen, "resources/read", { uri: `note://${asmaNoteId}` }, `note://${asmaNoteId}`);
    expect(read.result).toBeUndefined();
    expect(read.error?.message).toMatch(/not found/i);
  });
});

describe("list_company_members is for admins only", () => {
  it("refuses a member with a clear 403-style error and lists no one", async () => {
    const result = await callTool(bilal, "list_company_members");
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("Forbidden (403)");
    expect(text).toContain('"member"');
    expect(text).not.toContain("asma@example.com");
  });

  it("lists the admin's own company, with roles", async () => {
    const result = await callTool(asma, "list_company_members");
    expect(result.isError ?? false).toBe(false);
    const members = (result.structuredContent?.members ?? []) as { email: string; role: string }[];
    expect(members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ email: "asma@example.com", role: "admin" }),
        expect.objectContaining({ email: "bilal@example.com", role: "member" }),
      ]),
    );
    expect(members.map((m) => m.email)).not.toContain("chen@example.com");
  });

  it("shows another company's admin only their own company", async () => {
    const result = await callTool(chen, "list_company_members");
    const emails = ((result.structuredContent?.members ?? []) as { email: string }[]).map((m) => m.email);
    expect(emails).toEqual(["chen@example.com"]);
  });
});
