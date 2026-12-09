Live `/mcp` URL: https://learn-mcp-step-09.mtalha-dev.workers.dev/mcp (deployed 2026-12-08, version a74c97d2)

# Step 09 notes

## What this step adds

- **Three React widgets** (`widgets/`), built by `npm run build:widgets` (`scripts/build-widgets.ts`, Vite with `vite-plugin-singlefile`) into one self-contained HTML file each, then served as MCP Apps resources (`src/widgets.ts`, type `text/html;profile=mcp-app`):
  - `ui://stockroom/orders-table.html`: the orders table for `list_orders`. **Show more** pages with the same filters, and clicking a row opens that order's lines through `get_order`.
  - `ui://stockroom/sales-chart.html`: a bar chart for `get_sales_summary`, with buttons to regroup by month, product or customer for the same period, and a table that repeats the figures.
  - `ui://stockroom/order-form.html`: the order form for the new read-only `open_order_form` tool. You pick a customer and products, and **Place order** calls `create_order` through the host.
- **Tool to screen links**: `list_orders`, `get_sales_summary` and `open_order_form` carry `_meta.ui.resourceUri` (registered with `registerAppTool`). Every other tool is unchanged.
- **`create_order` is strict**: its input is `z.strictObject`, so an extra key such as `org_id` or `userId` is refused before anything runs.
- **Tests**: `test/widgets.test.ts` (resources listed and self-contained, tools linked, text still useful, widget source uses only standard APIs and never names a company or user id) and `test/tenancy/widgets.test.ts` (each widget's data and the form's order stay in the caller's company, including the enterprise company's dedicated database; smuggled ids refused; a removed member's submit gets 403).
- **CI**: `.github/workflows/step-09-ci.yml` builds the widgets, typechecks and runs the retrieval eval against a pgvector container, with no secrets.

## Decisions

- **Only the standard MCP Apps API.** The widgets use the `App` class from `@modelcontextprotocol/ext-apps` (`ontoolinput`, `ontoolresult`, `callServerTool`, `sendMessage`, host context). No `window.openai` and nothing Claude-only; a test scans the widget source for it.
- **The widget never knows the company.** It sends only business fields (`customer_email`, product names, quantities, `order_ref`). The host calls the server with the user's own token, so the server resolves the company and role from the token and re-checks membership, exactly as for a typed request.
- **Text first.** Every widget tool still returns a full text summary, so a client without MCP Apps (or a model reading the result) loses nothing. `open_order_form` tells the model to collect the order in chat and call `create_order` when no form is shown.
- **Idempotent submit.** The form makes one `FORM-XXXXXXXX` order reference per form, so a double click or retry can't create two orders.
- **Bundle size.** React and the ext-apps SDK make each widget about 460 KB (about 130 KB gzipped). I raised the build and test budget to 600,000 bytes rather than drop React; the widget's data payload stays small (at most 200 customers and 200 products, no ids).
- **Bundles are generated, not committed.** The build writes `dist/widgets/bundles.ts`, which the Worker imports. `predev`, `predeploy`, `pretest` and `typecheck` build it first.
- **Theming.** The widgets apply the host's theme, CSS variables and fonts (`applyDocumentTheme`, `applyHostStyleVariables`, `applyHostFonts`) and fall back to `light-dark()` colours, with a transparent background.

## Testing

- `npm run typecheck`: clean (server, tests, widgets).
- `npm test` (2026-12-08): **16 files, 288 tests, all passed** in about 18 minutes, including the step 07 cross-tenant suite (20), step 08's policy search isolation (6) and the new widget suites (12 and 9). Earlier runs hit Neon dropping the test connection mid-run; those files passed on rerun with no code change.
- `npm run build:widgets`: three self-contained HTML files, each under the 600,000-byte budget.
- The cross-tenant suite also checks that `resources/list` shows only the three `ui://stockroom/` widgets and that each widget's HTML holds no company's rows and no company or user id, not even the caller's own.
- After deploying: `/mcp` with no token gets `401` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`. Both `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server/api/auth` return `200`.
- `BETTER_AUTH_SECRET` on the Worker is a fresh random value piped straight into `wrangler secret put`, never printed and different from `.dev.vars`.

### Live testing (2026-12-08, deployed server)

- **Account A, Chenab, shared tier (Claude)** and **account B, Potohar, enterprise tier on `stockroom_enterprise_1` (ChatGPT)**.
- In both clients the table, chart and form widgets rendered.
- A placed order `FORM-T53X2U43` from the form. B then asked for `FORM-T53X2U43` and got "not found", so A's order is invisible to the other company.
- Screenshots in this folder:
  - `claude.png`, `claude-1.1.png` (form after **Place order**), `claude-2.png` (table), `claude-3.png` (chart)
  - `chatgpt.png`, `chatgpt-1.1.png` (form after **Place order**), `chatgpt-2.png`
  - `isolation.png` (B's "not found" for A's order)

## Security

- No tool, widget or result carries an org or user id; a test checks every widget tool's result.
- `create_order` refuses unknown keys, so a widget (or a prompt injection) can't pick a company.
- Membership and role are re-read on every call, so a removed member's form submit is refused with 403.
- Widgets render data only through React (no `innerHTML`), so customer and product names can't inject markup.
- The widget HTML is the same for every caller, so a shared cache can't leak one company's data through it.

## Client differences

None seen. In both Claude and ChatGPT the widgets showed inline and followed the host theme. **Show more**, **By product** and clicking a row all worked from inside the widget, and the form placed the order and showed a confirmation. That matches using only the standard ext-apps API, with no client-specific calls. I tested one browser per client, so other surfaces (Claude Desktop, mobile) weren't checked.

## Known limits

- Each widget is about 460 KB (461,984 bytes for the form, about 130 KB gzipped) because it bundles React and the ext-apps SDK with its Zod schemas. The host loads it once per conversation, and the per-call data payload stays small. Preact or a hand-written widget could cut it to a fraction, at the cost of plain React.
- The form lists at most 200 customers and 200 products; a bigger company would need search in the form.
- The chart is a simple SVG bar chart, not a charting library.

## Reflection

- **What I learned:** a widget is a view, not a gatekeeper. The form only sends business fields through the host, and the server still decides the company from the token and re-checks the role on every call, so the same isolation holds whether a person clicks a button or the model types a request.
- **What was hard and how I got past it:** proving the widgets couldn't leak. I made `create_order` refuse unknown keys, tested smuggled ids and a removed member, and had the cross-tenant suite read each widget's HTML for other companies' rows; and when Neon dropped test connections I reran the failed file rather than trusting a partial run.
- **What I will learn next on my own:** how to make the widgets smaller (each is about 460 KB with React), and how they behave on Claude Desktop and mobile, which I haven't tested yet.
