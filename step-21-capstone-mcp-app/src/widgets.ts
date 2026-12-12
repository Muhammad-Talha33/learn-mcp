import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built by `npm run build:widgets` (scripts/build-widgets.ts) from widgets/:
// each widget is one self-contained HTML file, with React, the ext-apps App
// class, the widget's code and its CSS all inlined, so the host's sandboxed
// frame never has to fetch anything. dist/ is git-ignored; test, dev, deploy
// and typecheck build it first.
import { WIDGET_HTML, WIDGET_VERSION } from "../dist/widgets/bundles";

// MCP Apps: the four screens of Stockroom Inventory, and the ui:// resources
// that serve them. Every screen is built from one small widget library
// (widgets/lib: KPI cards, charts, tables, forms) with the same props and theme.
//
// A tool points at its screen with _meta.ui.resourceUri (src/screen-tools.ts).
// A host that renders MCP Apps (Claude, ChatGPT) reads that resource, shows
// it in a sandboxed iframe and hands it the tool's result. A host that
// doesn't simply shows the tool's text, so every tool still answers in text.
//
// The screens are fixed (book lesson 20.10): the model picks which one fits
// the request and the server fills it with data. The model never writes HTML.
//
// The HTML is the same for every company and every user: no data is baked
// into it. Data reaches a widget only through tool results, and every tool
// call, including the ones a widget makes through the host, is checked
// against the caller's token, company and role like any other.

// Each URI carries a short hash of the widget's HTML (/v<hash>/, made by the
// build), so a redesigned widget gets a new URI. Hosts keep a widget by its
// URI: with a fixed URI, Claude kept showing the old look after a redesign was
// deployed, even in a new chat. The tool's _meta.ui.resourceUri, the resource
// list and resources/read all use the same versioned URI from here.
const versioned = (key: keyof typeof WIDGET_VERSION, file: string) => `ui://stockroom/v${WIDGET_VERSION[key]}/${file}`;

export const WIDGETS = {
  stockTable: {
    uri: versioned("stockTable", "stock-table.html"),
    name: "Stock table",
    description: "The company's products with stock on hand, reorder point, units on order and value; low stock first and highlighted. Shown by show_stock_table.",
  },
  reorderForm: {
    uri: versioned("reorderForm", "reorder-form.html"),
    name: "Reorder form",
    description: "A purchase order form, pre-filled with the products to reorder and suggested quantities. Shown by open_reorder_form; it submits through create_purchase_order.",
  },
  purchaseOrder: {
    uri: versioned("purchaseOrder", "purchase-order.html"),
    name: "Purchase order card",
    description: "One purchase order: supplier contact, lines, total, status and history, with buttons to approve, reject, mark sent or confirm delivery. Shown by show_purchase_order.",
  },
  inventoryDashboard: {
    uri: versioned("inventoryDashboard", "inventory-dashboard.html"),
    name: "Inventory dashboard",
    description: "KPI cards, stock value by supplier, products to reorder and orders needing attention. Shown by show_inventory_dashboard.",
  },
} as const;

export type WidgetName = keyof typeof WIDGETS;

/** The tool metadata that links a tool to its widget. */
export function widgetMeta(widget: WidgetName) {
  return { ui: { resourceUri: WIDGETS[widget].uri } };
}

export function registerWidgetResources(server: McpServer): void {
  for (const [key, widget] of Object.entries(WIDGETS) as [WidgetName, (typeof WIDGETS)[WidgetName]][]) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      {
        description: widget.description,
        mimeType: RESOURCE_MIME_TYPE,
        // No csp entry: the widget loads nothing from the network, so the
        // host's default (block everything) is exactly what it needs.
      },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: WIDGET_HTML[key] }],
      }),
    );
  }
}
