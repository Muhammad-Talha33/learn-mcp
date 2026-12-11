import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type EvalFile, runsInConnector, scorePrompt } from "../../scripts/eval-score";
import { rpc } from "../mcp";
import { connectAs } from "../oauth";

// Step 17: the eval prompts (evals/prompts.json) stay in step with the real
// tool list, and the scorer that grades a run is itself tested.

const file = JSON.parse((env as unknown as { TEST_EVAL_PROMPTS: string }).TEST_EVAL_PROMPTS) as EvalFile;

type ListedTool = { name: string; annotations?: { readOnlyHint?: boolean } };
let tools: ListedTool[] = [];

beforeAll(async () => {
  const token = await connectAs("evals.reader@example.com");
  const reply = await rpc(token, "tools/list", {});
  tools = (reply.result as { tools: ListedTool[] }).tools;
});

describe("the eval set", () => {
  it("has 30 prompts with unique ids", () => {
    expect(file.prompts).toHaveLength(30);
    expect(new Set(file.prompts.map((p) => p.id)).size).toBe(30);
  });

  it("expects only tools the server really has", () => {
    const names = new Set(tools.map((t) => t.name));
    for (const p of file.prompts) {
      for (const tool of [p.expect, ...(p.accept ?? [])]) if (tool !== null) expect(names, `${p.id}: ${tool}`).toContain(tool);
    }
  });

  it("marks a prompt as a write exactly when its tool can change data, so the connector run never writes", () => {
    const readOnly = new Map(tools.map((t) => [t.name, t.annotations?.readOnlyHint === true]));
    for (const p of file.prompts) {
      if (p.expect === null) continue;
      expect(p.kind === "write", `${p.id} (${p.expect})`).toBe(!readOnly.get(p.expect));
      if (runsInConnector(p)) for (const tool of p.accept ?? []) expect(readOnly.get(tool), `${p.id} accepts ${tool}`).toBe(true);
    }
  });

  it("covers every read-only tool at least once", () => {
    const expected = new Set(file.prompts.map((p) => p.expect));
    const missing = tools.filter((t) => t.annotations?.readOnlyHint === true && !expected.has(t.name)).map((t) => t.name);
    expect(missing).toEqual([]);
  });

  it("includes a cross-company refusal and prompts that need no tool", () => {
    expect(file.prompts.some((p) => p.kind === "refusal")).toBe(true);
    expect(file.prompts.filter((p) => p.expect === null).length).toBeGreaterThanOrEqual(2);
  });
});

describe("the scorer", () => {
  const order = file.prompts.find((p) => p.id === "E11")!;
  const offTopic = file.prompts.find((p) => p.expect === null)!;
  const withAccept = file.prompts.find((p) => p.accept?.length && p.kind !== "write")!;
  const withPattern = file.prompts.find((p) => Object.values(p.args ?? {}).some((v) => typeof v === "string" && v.startsWith("~")))!;

  it("passes the right tool with the right arguments", () => {
    expect(scorePrompt(order, [{ name: "get_order", input: { order_ref: "KHI-1042" } }]).verdict).toBe("pass");
  });

  it("fails a wrong tool, wrong arguments, or no call", () => {
    expect(scorePrompt(order, [{ name: "list_orders", input: {} }]).verdict).toBe("wrong_tool");
    expect(scorePrompt(order, [{ name: "get_order", input: { order_ref: "khi-1042" } }]).verdict).toBe("wrong_args");
    expect(scorePrompt(order, []).verdict).toBe("missed");
  });

  it("accepts an alternative tool the prompt lists", () => {
    expect(scorePrompt(withAccept, [{ name: withAccept.accept![0]!, input: {} }]).verdict).toBe("pass");
  });

  it("matches ~patterns case-insensitively", () => {
    const [key, want] = Object.entries(withPattern.args!).find(([, v]) => typeof v === "string" && v.startsWith("~"))!;
    const value = `The ${(want as string).slice(1).toUpperCase()} one`;
    expect(scorePrompt(withPattern, [{ name: withPattern.expect!, input: { [key]: value } }]).verdict).toBe("pass");
  });

  it("fails any call where no tool is expected", () => {
    expect(scorePrompt(offTopic, []).verdict).toBe("pass");
    expect(scorePrompt(offTopic, [{ name: "whoami", input: {} }]).verdict).toBe("unexpected_call");
  });
});
