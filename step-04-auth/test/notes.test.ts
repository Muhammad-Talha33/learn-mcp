import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { notePrefix } from "../src/notes";
import { recoverable } from "../src/tools";
import { connectAs } from "./oauth";

// /mcp needs a token from step 4 on, so every request below carries one for a
// real signed-in user, obtained through the same OAuth flow a client uses.
let token = "";
beforeAll(async () => {
  token = await connectAs("notes-tester@example.com");
}, 30_000);

// The tests call the Worker the way a client does, over /mcp, so they check the
// tool names, schemas and results the model actually sees. KV here is the
// local simulated namespace from wrangler.jsonc, never your real one.

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

interface JsonRpcReply {
  id: number;
  result?: ToolResult;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

let nextId = 1;

type McpMethod =
  | "tools/call"
  | "tools/list"
  | "resources/list"
  | "resources/templates/list"
  | "resources/read"
  | "prompts/list"
  | "prompts/get";

// The 2026-07-28 transport puts the protocol version, client info and client
// capabilities on every request (no initialize handshake), and repeats the
// method and the tool, resource or prompt name in headers so proxies can route
// without parsing the body.
function mcpRequest(
  method: McpMethod,
  params: Record<string, unknown>,
  toolName?: string,
): Request {
  const body = {
    jsonrpc: "2.0",
    id: nextId++,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };

  const headers: Record<string, string> = {
    // A direct fetch() into the Worker has no network layer to add Host, and
    // createMcpHandler refuses requests without one (DNS-rebinding protection).
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
    Authorization: `Bearer ${token}`,
  };
  if (toolName) headers["Mcp-Name"] = toolName;

  return new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function toolRequest(name: string, args: Record<string, unknown>): Request {
  return mcpRequest("tools/call", { name, arguments: args }, name);
}

// The handler answers tools/call with plain JSON today (responseMode "auto"),
// but the transport allows a one-event SSE stream too, so read either.
async function readJsonRpc(response: Response): Promise<JsonRpcReply> {
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text}`);
  if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
    const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
    if (!dataLine) throw new Error(`No data line in SSE response: ${text}`);
    return JSON.parse(dataLine.slice("data:".length)) as JsonRpcReply;
  }
  return JSON.parse(text) as JsonRpcReply;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<JsonRpcReply> {
  return readJsonRpc(await exports.default.fetch(toolRequest(name, args)));
}

// Any other MCP request. The result shape depends on the method, so callers
// cast it to what they expect.
async function rpc<T>(
  method: McpMethod,
  params: Record<string, unknown> = {},
  name?: string,
): Promise<{ result?: T; error?: JsonRpcReply["error"] }> {
  const reply = await readJsonRpc(await exports.default.fetch(mcpRequest(method, params, name)));
  return { result: reply.result as T | undefined, error: reply.error };
}

// A successful call: no protocol error and no tool error.
async function callOk(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const reply = await callTool(name, args);
  expect(reply.error).toBeUndefined();
  expect(reply.result?.isError ?? false).toBe(false);
  return reply.result as ToolResult;
}

// A recoverable error is a tool result with isError (which the model reads),
// not a protocol error (which the host shows as a failure), and its text says
// what to do next. Each fragment checks one part of that message.
function expectToolError(reply: JsonRpcReply, ...fragments: string[]): string {
  expect(reply.error).toBeUndefined();
  expect(reply.result?.isError).toBe(true);
  const text = reply.result?.content[0]?.text ?? "";
  for (const fragment of fragments) expect(text).toContain(fragment);
  return text;
}

const MISSING_ID = "00000000-0000-4000-8000-000000000000";

describe("notes tools", () => {
  // The first request to reach the Worker loads src/index.ts and its imports
  // (agents, the MCP SDK, zod). That one-off cold start took 0.9-1.7 s in
  // step 01 and can pass 5 s on a slower machine, so pay it once, before the
  // tests, with its own generous limit. The tests below keep the default 5 s
  // timeout, so a real slowdown still fails them.
  beforeAll(async () => {
    const response = await exports.default.fetch(
      new Request("http://localhost/", { headers: { Host: "localhost" } }),
    );
    await response.text(); // a 404 is fine: we only need the module loaded
  }, 30_000);

  it("advertises the right annotations and an output schema for every tool", async () => {
    const reply = await readJsonRpc(await exports.default.fetch(mcpRequest("tools/list", {})));
    expect(reply.error).toBeUndefined();

    interface ListedTool {
      name: string;
      outputSchema?: object;
      annotations?: Record<string, unknown>;
    }
    const tools = (reply.result as unknown as { tools: ListedTool[] }).tools;
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
      "whoami",
    ]);

    // What a host uses to decide what to auto-approve and what to confirm.
    const expected: Record<string, { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean }> = {
      list_notes: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      get_note: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      create_note: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      delete_note: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      whoami: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      list_company_members: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    };
    for (const [name, hints] of Object.entries(expected)) {
      const tool = byName[name];
      expect(tool?.outputSchema).toBeDefined();
      expect(tool?.annotations).toMatchObject({ ...hints, openWorldHint: false });
      expect(typeof tool?.annotations?.title).toBe("string");
    }
  });

  it("creates, reads, lists and deletes a note", async () => {
    const created = await callOk("create_note", {
      title: "Call with Ali at Karachi Foods",
      body: "Wants the new price list by Friday.",
      category: "call",
    });
    const note = created.structuredContent as { id: string; title: string; category: string };
    expect(note.title).toBe("Call with Ali at Karachi Foods");
    expect(note.category).toBe("call");
    expect(created.content[0]?.text).toContain(note.id);

    const read = await callOk("get_note", { id: note.id });
    expect(read.structuredContent).toMatchObject({
      id: note.id,
      body: "Wants the new price list by Friday.",
    });

    const listed = await callOk("list_notes", {});
    const ids = (listed.structuredContent?.notes as { id: string }[]).map((n) => n.id);
    expect(ids).toContain(note.id);

    const deleted = await callOk("delete_note", { id: note.id });
    expect(deleted.structuredContent).toEqual({ id: note.id, deleted: true });

    // Gone: reading or deleting it again is a recoverable error that names
    // the next step.
    for (const tool of ["get_note", "delete_note"]) {
      const again = await callTool(tool, { id: note.id });
      expect(again.result?.isError).toBe(true);
      expect(again.result?.content[0]?.text).toContain("list_notes");
    }
  });

  it("defaults the category to general", async () => {
    const created = await callOk("create_note", { title: "Reminder", body: "Check stock levels." });
    expect(created.structuredContent?.category).toBe("general");
  });

  it("explains how to recover when a note does not exist", async () => {
    for (const tool of ["get_note", "delete_note"]) {
      expectToolError(await callTool(tool, { id: MISSING_ID }), MISSING_ID, "list_notes");
    }
  });

  it("refuses bad input with a message that names the field and the fix", async () => {
    // A title where an id belongs: the commonest mistake, so the fix is named.
    expectToolError(
      await callTool("get_note", { id: "Call with Ali" }),
      "id:",
      "not a title",
      "list_notes",
    );
    expectToolError(await callTool("delete_note", {}), "id:");
    expectToolError(
      await callTool("create_note", { title: "x".repeat(121), body: "Too long a title." }),
      "title:",
      "120 characters or fewer",
    );
    expectToolError(
      await callTool("create_note", { title: "Empty body", body: "   " }),
      "body:",
      "must not be empty",
    );
    expectToolError(
      await callTool("create_note", { title: "Bad category", body: "Text.", category: "phone" }),
      "category:",
      "'general'",
    );
    expectToolError(await callTool("list_notes", { limit: 51 }), "limit:");
  });

  it("never says 'no notes' for a cursor that leads nowhere", async () => {
    // Local KV returns an empty page for a made-up cursor, while live KV may
    // reject it. Either way the model must be told to start again, not that
    // the user has no notes.
    const reply = await callTool("list_notes", { cursor: "made-up-cursor" });
    const text = reply.result?.content[0]?.text ?? "";
    expect(text).not.toContain("There are no notes yet");
    expect(text).toContain("without a cursor");
  });

  it("tells the model when a stored note can't be read, and still lets it be deleted", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    // Store it under the signed-in tester's own key, as create_note would.
    const me = (await callOk("whoami", {})).structuredContent as { orgId: string; userId: string };
    await env.NOTES.put(`${notePrefix(me)}${id}`, "{ this is not json");

    expectToolError(await callTool("get_note", { id }), id, "can't read", "delete_note");
    const deleted = await callOk("delete_note", { id });
    expect(deleted.structuredContent).toEqual({ id, deleted: true });
  });

  it("hides storage failures behind a message the model can act on", async () => {
    // KV can't be made to fail on demand, so this checks the wrapper directly.
    const handler = recoverable("create_note", "The note was probably not saved.", async () => {
      throw new Error("KV PUT failed: internal detail 7f3a");
    });
    const result = await handler({});

    expect(result.isError).toBe(true);
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(text).toContain("not a problem with the input");
    expect(text).toContain("probably not saved");
    expect(text).not.toContain("7f3a");
  });

  it("pages the list with limit and nextCursor", async () => {
    for (let i = 1; i <= 3; i++) {
      await callOk("create_note", { title: `Paging note ${i}`, body: "Paging test." });
    }

    const first = await callOk("list_notes", { limit: 2 });
    const firstPage = first.structuredContent as { notes: { id: string }[]; nextCursor: string | null };
    expect(firstPage.notes).toHaveLength(2);
    expect(firstPage.nextCursor).not.toBeNull();

    const second = await callOk("list_notes", { limit: 2, cursor: firstPage.nextCursor });
    const secondPage = second.structuredContent as { notes: { id: string }[] };
    const firstIds = firstPage.notes.map((n) => n.id);
    for (const n of secondPage.notes) expect(firstIds).not.toContain(n.id);
  });
});

describe("notes as resources", () => {
  interface ListedResource {
    uri: string;
    name: string;
    title?: string;
    mimeType?: string;
  }
  interface ReadResult {
    contents: { uri: string; mimeType?: string; text?: string }[];
    cacheScope?: string;
  }

  it("advertises the note://{id} template", async () => {
    const { result, error } = await rpc<{ resourceTemplates: { uriTemplate: string }[] }>(
      "resources/templates/list",
    );
    expect(error).toBeUndefined();
    expect(result?.resourceTemplates.map((t) => t.uriTemplate)).toContain("note://{id}");
  });

  it("lists a new note and reads it back over MCP", async () => {
    const created = await callOk("create_note", {
      title: "Meeting with Sara at Lahore Traders",
      body: "Agreed a trial order of 40 cases.",
      category: "meeting",
    });
    const id = (created.structuredContent as { id: string }).id;
    const uri = `note://${id}`;

    const listed = await rpc<{ resources: ListedResource[] }>("resources/list");
    expect(listed.error).toBeUndefined();
    const entry = listed.result?.resources.find((r) => r.uri === uri);
    expect(entry).toMatchObject({ name: "Meeting with Sara at Lahore Traders", mimeType: "text/plain" });

    const read = await rpc<ReadResult>("resources/read", { uri }, uri);
    expect(read.error).toBeUndefined();
    expect(read.result?.contents).toHaveLength(1);
    expect(read.result?.contents[0]).toMatchObject({ uri, mimeType: "text/plain" });
    expect(read.result?.contents[0]?.text).toContain("Agreed a trial order of 40 cases.");
    expect(read.result?.contents[0]?.text).toContain("Category: meeting");
    // Notes become per-user in step 4: no shared cache may keep them.
    expect(read.result?.cacheScope).toBe("private");
  });

  it("shows each listed note under its own title, not the template's", async () => {
    // Clients such as the MCP Inspector show a resource's title before its
    // name, so a shared title would make every note look the same.
    const titles = ["Call with Bilal at Quetta Mart", "Meeting with Hina at Multan Wholesale"];
    const uris: string[] = [];
    for (const title of titles) {
      const created = await callOk("create_note", { title, body: "Title test.", category: "general" });
      uris.push(`note://${(created.structuredContent as { id: string }).id}`);
    }

    const listed = await rpc<{ resources: ListedResource[] }>("resources/list");
    expect(listed.error).toBeUndefined();
    titles.forEach((title, i) => {
      const entry = listed.result?.resources.find((r) => r.uri === uris[i]);
      expect(entry).toMatchObject({ name: title, title });
    });
  });

  it("answers 'Resource not found' for a missing or malformed note", async () => {
    for (const uri of [`note://${MISSING_ID}`, "note://Call%20with%20Ali"]) {
      const read = await rpc<ReadResult>("resources/read", { uri }, uri);
      expect(read.result).toBeUndefined();
      expect(read.error?.code).toBe(-32602);
      expect(read.error?.data?.uri).toBe(uri);
    }
  });
});

describe("summarize_notes prompt", () => {
  interface PromptResult {
    messages: { role: string; content: { type: string; text: string } }[];
  }

  it("is listed with one optional category argument", async () => {
    const { result, error } = await rpc<{
      prompts: { name: string; arguments?: { name: string; required?: boolean }[] }[];
    }>("prompts/list");
    expect(error).toBeUndefined();
    const prompt = result?.prompts.find((p) => p.name === "summarize_notes");
    expect(prompt?.arguments).toEqual([expect.objectContaining({ name: "category", required: false })]);
  });

  it("tells the model to page through every note, for all categories or one", async () => {
    const all = await rpc<PromptResult>("prompts/get", { name: "summarize_notes" }, "summarize_notes");
    expect(all.error).toBeUndefined();
    const allText = all.result?.messages[0]?.content.text ?? "";
    expect(all.result?.messages[0]?.role).toBe("user");
    expect(allText).toContain("list_notes");
    expect(allText).toContain("nextCursor");
    expect(allText).toContain("not in date order");
    expect(allText).not.toContain("category is");

    const calls = await rpc<PromptResult>(
      "prompts/get",
      { name: "summarize_notes", arguments: { category: "call" } },
      "summarize_notes",
    );
    expect(calls.error).toBeUndefined();
    expect(calls.result?.messages[0]?.content.text).toContain("category is 'call'");
  });

  it("refuses a category that doesn't exist", async () => {
    const bad = await rpc<PromptResult>(
      "prompts/get",
      { name: "summarize_notes", arguments: { category: "phone" } },
      "summarize_notes",
    );
    expect(bad.result).toBeUndefined();
    expect(bad.error?.code).toBe(-32602);
  });
});
