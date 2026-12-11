import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, orgOf, rpc, seedCompany } from "./mcp";
import { connectAs } from "./oauth";

// MCP Apps (step 9): the widgets are served as self-contained ui://
// resources, each widget tool points at one, and every one of those tools
// still answers in text for clients that show no screens.
// The tenant-isolation side of the widgets is in test/tenancy/widgets.test.ts.

const MIME = "text/html;profile=mcp-app";
const SCREENS: Record<string, string> = {
  list_orders: "ui://stockroom/orders-table.html",
  get_sales_summary: "ui://stockroom/sales-chart.html",
  open_order_form: "ui://stockroom/order-form.html",
  // Step 14: a sales report's progress and result.
  generate_sales_report: "ui://stockroom/task-status.html",
  start_sales_report: "ui://stockroom/task-status.html",
  get_report_status: "ui://stockroom/task-status.html",
  // Step 15: list_recent_events has no screen; its answer is text and structured content.
  // Step 19: the dashboard (approved parts) and the forecast (a fixed screen).
  show_dashboard: "ui://stockroom/dashboard.html",
  get_sales_forecast: "ui://stockroom/sales-forecast.html",
  // Step 20: the plan and this month's usage (no checkout in it).
  get_my_plan: "ui://stockroom/plan-usage.html",
};

type Tool = { name: string; description?: string; _meta?: { ui?: { resourceUri?: string } } };
type Resource = { uri: string; mimeType?: string };

let token = "";

beforeAll(async () => {
  token = await connectAs("widgets@example.com");
  await seedCompany(await orgOf(token));
}, 120_000);

async function readResource(uri: string): Promise<{ uri: string; mimeType?: string; text?: string }> {
  const reply = await rpc(token, "resources/read", { uri }, uri);
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  const contents = (reply.result as { contents: { uri: string; mimeType?: string; text?: string }[] }).contents;
  expect(contents).toHaveLength(1);
  return contents[0] as { uri: string; mimeType?: string; text?: string };
}

describe("the widgets are ui:// resources", () => {
  it("lists all four with the MCP Apps HTML type", async () => {
    const { resources } = (await rpc(token, "resources/list", {})).result as { resources: Resource[] };
    for (const uri of Object.values(SCREENS)) {
      expect(resources.find((r) => r.uri === uri)?.mimeType, uri).toBe(MIME);
    }
  });

  it.each([...new Set(Object.values(SCREENS))])("serves %s as one self-contained HTML file", async (uri) => {
    const resource = await readResource(uri);
    expect(resource.mimeType).toBe(MIME);
    const html = resource.text ?? "";
    expect(html.toLowerCase().startsWith("<!doctype html>")).toBe(true);
    // Everything inlined: no script, stylesheet or image fetched from anywhere.
    expect(html).not.toMatch(/<script[^>]*\ssrc=/i);
    expect(html).not.toMatch(/<link[^>]*rel=["']?stylesheet/i);
    expect(html).not.toMatch(/\s(?:src|href)=["']?(?:https?:)?\/\//i);
    expect(html).toContain('<div id="root">');
    // Small enough to send with every conversation.
    expect(html.length).toBeLessThan(600_000);
  });

  it("is the same page for every caller: no data is baked into it", async () => {
    const other = await connectAs("widgets-other@example.com");
    for (const uri of Object.values(SCREENS)) {
      const mine = (await readResource(uri)).text;
      const reply = await rpc(other, "resources/read", { uri }, uri);
      const theirs = (reply.result as { contents: { text?: string }[] }).contents[0]?.text;
      expect(theirs, uri).toBe(mine);
    }
  });
});

describe("tools point at their widget", () => {
  it("links list_orders, get_sales_summary, open_order_form and the report tools to their screens, and nothing else", async () => {
    const { tools } = (await rpc(token, "tools/list", {})).result as { tools: Tool[] };
    for (const tool of tools) {
      expect(tool._meta?.ui?.resourceUri, tool.name).toBe(SCREENS[tool.name]);
    }
    for (const name of Object.keys(SCREENS)) expect(tools.map((t) => t.name)).toContain(name);
  });

  it("tells the model which screen each tool shows", async () => {
    const { tools } = (await rpc(token, "tools/list", {})).result as { tools: Tool[] };
    const description = (name: string) => tools.find((t) => t.name === name)?.description ?? "";
    expect(description("list_orders")).toMatch(/table/);
    expect(description("get_sales_summary")).toMatch(/chart/);
    expect(description("open_order_form")).toMatch(/form/);
    expect(description("create_order")).toContain("open_order_form");
  });

  it("still answers in text, for clients that show no screens", async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["list_orders", { page_size: 5 }],
      ["get_sales_summary", { group_by: "month" }],
      ["open_order_form", {}],
    ];
    for (const [name, args] of calls) {
      const result = await callTool(token, name, args);
      expect(result.isError ?? false, result.content[0]?.text).toBe(false);
      expect(result.content[0]?.type, name).toBe("text");
      expect(result.content[0]?.text.length, name).toBeGreaterThan(40);
      expect(result.structuredContent, name).toBeDefined();
    }
    const form = await callTool(token, "open_order_form");
    expect(form.content[0]?.text).toContain("create_order");
  });
});

describe("the widget code", () => {
  // The widgets' source files, read in Node by vitest.config.ts.
  // Comments are taken out first: they may explain what the code must never do.
  const withComments = JSON.parse((env as unknown as { TEST_WIDGET_SOURCES: string }).TEST_WIDGET_SOURCES) as Record<string, string>;
  const sources = Object.fromEntries(
    Object.entries(withComments).map(([file, code]) => [
      file,
      code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1").replace(/\{\/\*[\s\S]*?\*\/\}/g, ""),
    ]),
  );

  it("is there to check", () => {
    expect(Object.keys(sources)).toEqual(expect.arrayContaining(["orders-table.tsx", "sales-chart.tsx", "order-form.tsx", "task-status.tsx"]));
  });

  it("uses only the standard MCP Apps API, nothing host-specific", () => {
    for (const [file, code] of Object.entries(sources)) {
      expect(code, file).not.toMatch(/window\.openai|\bopenai\b|claude\.ai|anthropic/i);
    }
  });

  it("never renders data as HTML", () => {
    for (const [file, code] of Object.entries(sources)) {
      expect(code, file).not.toMatch(/dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    }
  });

  it("never holds or sends a company or user id", () => {
    for (const [file, code] of Object.entries(sources)) {
      expect(code, file).not.toMatch(/org_?id|organization_?id|user_?id|tenant/i);
    }
  });
});
