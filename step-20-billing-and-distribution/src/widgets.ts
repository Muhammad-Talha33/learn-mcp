import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built by `npm run build:widgets` (scripts/build-widgets.ts) from widgets/:
// each widget is one self-contained HTML file, with React, the ext-apps App
// class, the widget's code and its CSS all inlined, so the host's sandboxed
// frame never has to fetch anything. dist/ is git-ignored; test, dev, deploy
// and typecheck build it first.
import { WIDGET_HTML } from "../dist/widgets/bundles";

// MCP Apps (step 9, the step 14 task status and the step 19 dashboard and
// forecast): the screens this server can show, and the ui:// resources that
// serve them. Since step 19 every screen is built from one small widget
// library (widgets/lib: KPI cards, charts, tables, forms, reports) with the
// same props and theme.
//
// A tool points at its screen with _meta.ui.resourceUri (see order-tools.ts).
// A host that renders MCP Apps (Claude, ChatGPT) reads that resource, shows
// it in a sandboxed iframe and hands it the tool's result. A host that
// doesn't simply shows the tool's text, so every tool still answers in text.
//
// Most are fixed screens (book lesson 20.10): the model picks which one fits
// the request and the server fills it with data. The dashboard is built from
// approved parts: the model picks the panels, the server fills each one from a
// fixed query. The model never writes HTML.
//
// The HTML is the same for every company and every user: no data is baked
// into it. Data reaches a widget only through tool results, and every tool
// call, including the ones a widget makes through the host, is checked
// against the caller's token, company and role like any other.

export const WIDGETS = {
  ordersTable: {
    uri: "ui://stockroom/orders-table.html",
    name: "Orders table",
    description: "A table of the signed-in company's orders, with paging and order details. Shown by list_orders.",
  },
  salesChart: {
    uri: "ui://stockroom/sales-chart.html",
    name: "Sales chart",
    description: "A bar chart of the signed-in company's sales by month, product or customer. Shown by get_sales_summary.",
  },
  orderForm: {
    uri: "ui://stockroom/order-form.html",
    name: "Order form",
    description: "A form to record a new order for the signed-in company. Shown by open_order_form; it submits through create_order.",
  },
  // Step 14: a sales report's progress, then the finished report.
  taskStatus: {
    uri: "ui://stockroom/task-status.html",
    name: "Report task status",
    description:
      "A sales report's progress (the page being read, or that it waits for confirmation) and then the finished report. Shown by generate_sales_report, start_sales_report and get_report_status.",
  },
  // Step 19: generative UI.
  dashboard: {
    uri: "ui://stockroom/dashboard.html",
    name: "Sales dashboard",
    description:
      "A dashboard the assistant puts together from approved panels: KPI cards (with the change against the previous period), a bar or line chart, fixed tables and short notes. Shown by show_dashboard.",
  },
  salesForecast: {
    uri: "ui://stockroom/sales-forecast.html",
    name: "Sales forecast",
    description: "KPI cards and a line chart of monthly revenue with a straight-line forecast dashed beside the actuals. Shown by get_sales_forecast.",
  },
  // Step 20: the plan and this month's usage. No checkout, no payment form.
  planUsage: {
    uri: "ui://stockroom/plan-usage.html",
    name: "Plan and usage",
    description: "The company's plan, this month's units used and left, when the count resets, and the plans available. Shown by get_my_plan. It has no checkout.",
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
