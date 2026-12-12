import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { WIDGET_HTML } from "../dist/widgets/bundles";
import { WIDGETS } from "../src/widgets";
import { callTool, orgOf, rpc, seedCompany } from "./mcp";
import { connectAs } from "./oauth";

// MCP Apps: Stockroom Inventory's four screens are self-contained ui://
// resources, exactly four tools point at them, the descriptions tell the
// model which screen fits which request, and every screen tool still answers
// in text for clients that show no screens.

const MIME = "text/html;profile=mcp-app";
// Each URI carries the first 12 hex digits of the widget's SHA-256
// (ui://stockroom/v<hash>/<file>), so a redesign gets a new URI and hosts
// can't keep showing the old one (NOTES.md, Known limits).
const SCREENS: Record<string, string> = {
  show_stock_table: WIDGETS.stockTable.uri,
  open_reorder_form: WIDGETS.reorderForm.uri,
  show_purchase_order: WIDGETS.purchaseOrder.uri,
  show_inventory_dashboard: WIDGETS.inventoryDashboard.uri,
};
const FILES: Record<keyof typeof WIDGETS, string> = {
  stockTable: "stock-table.html",
  reorderForm: "reorder-form.html",
  purchaseOrder: "purchase-order.html",
  inventoryDashboard: "inventory-dashboard.html",
};

async function sha256Prefix(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
}

type Tool = { name: string; description?: string; annotations?: Record<string, unknown>; _meta?: { ui?: { resourceUri?: string } } };
type Resource = { uri: string; mimeType?: string };

let token = "";

beforeAll(async () => {
  token = await connectAs("widgets@example.com");
  await seedCompany(await orgOf(token), "chenab");
}, 120_000);

async function readResource(as: string, uri: string): Promise<{ uri: string; mimeType?: string; text?: string }> {
  const reply = await rpc(as, "resources/read", { uri }, uri);
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  const contents = (reply.result as { contents: { uri: string; mimeType?: string; text?: string }[] }).contents;
  expect(contents).toHaveLength(1);
  return contents[0] as { uri: string; mimeType?: string; text?: string };
}

describe("the widgets are ui:// resources", () => {
  it("version each URI with a hash of the widget's own HTML, so a redesign gets a new URI", async () => {
    for (const [key, file] of Object.entries(FILES) as [keyof typeof WIDGETS, string][]) {
      const hash = await sha256Prefix(WIDGET_HTML[key]);
      expect(WIDGETS[key].uri).toBe(`ui://stockroom/v${hash}/${file}`);
    }
    // Four different widgets, four different URIs.
    expect(new Set(Object.values(SCREENS)).size).toBe(4);
  });


  it("lists all four with the MCP Apps HTML type", async () => {
    const { resources } = (await rpc(token, "resources/list", {})).result as { resources: Resource[] };
    for (const uri of Object.values(SCREENS)) expect(resources.find((r) => r.uri === uri)?.mimeType, uri).toBe(MIME);
  });

  it.each(Object.values(SCREENS))("serves %s as one self-contained HTML file", async (uri) => {
    const resource = await readResource(token, uri);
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
      expect((await readResource(other, uri)).text, uri).toBe((await readResource(token, uri)).text);
    }
  });
});

describe("tools point at their widget", () => {
  it("links the four screen tools to their screens, and nothing else", async () => {
    const { tools } = (await rpc(token, "tools/list", {})).result as { tools: Tool[] };
    for (const tool of tools) expect(tool._meta?.ui?.resourceUri, tool.name).toBe(SCREENS[tool.name]);
    for (const name of Object.keys(SCREENS)) expect(tools.map((t) => t.name)).toContain(name);
  });

  it("marks every screen tool read-only: a screen changes nothing until the user acts in it", async () => {
    const { tools } = (await rpc(token, "tools/list", {})).result as { tools: Tool[] };
    for (const name of Object.keys(SCREENS)) expect(tools.find((t) => t.name === name)?.annotations?.readOnlyHint, name).toBe(true);
  });

  it("tells the model which screen each request needs", async () => {
    const { tools } = (await rpc(token, "tools/list", {})).result as { tools: Tool[] };
    const description = (name: string) => tools.find((t) => t.name === name)?.description ?? "";
    expect(description("show_stock_table")).toMatch(/table/);
    expect(description("show_stock_table")).toMatch(/running low/);
    expect(description("open_reorder_form")).toMatch(/form/);
    expect(description("open_reorder_form")).toContain("create_purchase_order");
    expect(description("show_purchase_order")).toMatch(/card/);
    expect(description("show_inventory_dashboard")).toMatch(/dashboard/);
    // The text tools point to the screens, so the model can choose either.
    expect(description("create_purchase_order")).toContain("open_reorder_form");
    expect(description("list_purchase_orders")).toContain("show_purchase_order");
  });

  it("still answers in text, for clients that show no screens", async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["show_stock_table", {}],
      ["open_reorder_form", {}],
      ["show_purchase_order", { po_ref: "PO-CHNA0003" }],
      ["show_inventory_dashboard", {}],
    ];
    for (const [name, args] of calls) {
      const result = await callTool(token, name, args);
      expect(result.isError ?? false, result.content[0]?.text).toBe(false);
      expect(result.content[0]?.type, name).toBe("text");
      expect(result.content[0]?.text.length, name).toBeGreaterThan(40);
      expect(result.structuredContent, name).toBeDefined();
      // Each screen knows the viewer's role (to show or hide buttons), never their id.
      expect(result.structuredContent?.viewer, name).toEqual({ role: "admin", can_manage: true });
    }
  });
});

describe("the widget code", () => {
  // The widgets' source files, read in Node by vitest.config.ts. Comments are
  // taken out first: they may explain what the code must never do.
  const withComments = JSON.parse((env as unknown as { TEST_WIDGET_SOURCES: string }).TEST_WIDGET_SOURCES) as Record<string, string>;
  const sources = Object.fromEntries(
    Object.entries(withComments).map(([file, code]) => [
      file,
      code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1").replace(/\{\/\*[\s\S]*?\*\/\}/g, ""),
    ]),
  );

  it("is there to check", () => {
    expect(Object.keys(sources)).toEqual(
      expect.arrayContaining(["stock-table.tsx", "reorder-form.tsx", "purchase-order.tsx", "inventory-dashboard.tsx"]),
    );
  });

  it("uses only the standard MCP Apps API, nothing host-specific", () => {
    for (const [file, code] of Object.entries(sources)) expect(code, file).not.toMatch(/window\.openai|\bopenai\b|claude\.ai|anthropic/i);
  });

  it("never renders data as HTML", () => {
    for (const [file, code] of Object.entries(sources)) {
      expect(code, file).not.toMatch(/dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    }
  });

  it("never holds or sends a company or user id", () => {
    for (const [file, code] of Object.entries(sources)) expect(code, file).not.toMatch(/org_?id|organization_?id|user_?id|tenant/i);
  });
});
