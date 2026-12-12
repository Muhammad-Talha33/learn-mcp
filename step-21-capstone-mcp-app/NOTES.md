# Step 21 notes: Stockroom Inventory (capstone)

**Live production `/mcp` URL:** https://learn-mcp-step-21.mtalha-dev.workers.dev/mcp
Staging: https://learn-mcp-step-21-staging.mtalha-dev.workers.dev/mcp

- **Demo video (up to 3 minutes):** _link to add_
- **Project defence video:** _link to add_
- **Screenshots (13):** `claude.png` (Chenab Traders in Claude), `claude-2-stock.png`, `claude-3-reorder.png`, `claude-4-confirm.png`, `claude-before-approval.png`, `claude-approval.png`, `claude-7-status.png`, `claude-8-cross-tenant.png`; `chatgpt.png` (Potohar Hardware in ChatGPT), `chatgpt-2-dashboard.png`, `chatgpt-3-po-before-approve.png`, `chatgpt-3-po-after-approve.png`, `chatgpt-cross-tenant.png`

## The product

Stockroom Inventory is Stockroom's next product: an AI-native inventory and purchasing app for small distributors and retailers. Staff run the stockroom by asking Claude or ChatGPT ("what's running low?", "reorder rice from Indus Foods", "did the oil come in?"), and the right screen appears in the chat. Managers approve spend, and the app follows each purchase order from request to delivery.

## Design (agreed in the prompt 2 interview, 2026-12-12)

| Question | Answer |
| --- | --- |
| Roles | `staff` (counts stock, receives deliveries, drafts orders), `manager` (approves, sends, cancels, manages suppliers and products), `admin` (the owner: everything, plus the team and the approval threshold) |
| Approval | Orders below PKR 50,000 are approved at once. At or over it, the user types `ORDER` to confirm, and a manager approves. A manager can't approve their own order; the admin may, and it is recorded as self-approved in the order's history and the audit log |
| Deliveries | Full deliveries only. A short delivery is recorded as a stock movement and the order stays open |
| Reminders | The approval Workflow reminds after 1 and 3 days, cancels an order nobody approved in 7 days, and marks a sent order overdue on its expected date |
| Locations, units, money | One location per company; whole units; PKR |
| Counting | A count sets the stock to what was counted, and the difference is recorded as an adjustment |
| "Send to supplier" | Only marks the order sent (no email sender) |

**Tenants and roles.** Better Auth with the organization plugin; the company comes only from the verified token, and the role is read from D1 on every request.

**Neon tables** (`db/migrations/0002_inventory.sql`, 3NF, every table with `org_id` and forced row-level security): `suppliers`, `products`, `stock_levels` (one row per product: on hand), `stock_movements` (the ledger: receipt, sale, adjustment, count), `purchase_orders`, `purchase_order_lines`, `purchase_order_history`, `company_settings` (threshold, currency) and `audit_log` (append-only for the server's role).

**Tools (37).** Every read tool has `readOnlyHint: true`; destructive ones have `destructiveHint: true` and confirm.

| Area | Tools |
| --- | --- |
| Products and stock | `list_products`, `get_product`, `create_product`, `update_product`, `archive_product` (confirms with the SKU), `record_stock_movement`, `list_stock_movements` |
| Suppliers | `list_suppliers`, `get_supplier`, `create_supplier`, `update_supplier` |
| Purchase orders | `create_purchase_order` (confirms with `ORDER` at the threshold), `list_purchase_orders`, `get_purchase_order`, `get_purchase_order_status`, `approve_purchase_order`, `reject_purchase_order`, `mark_purchase_order_sent`, `confirm_delivery`, `cancel_purchase_order` (confirms with the PO reference) |
| PO draft (Durable Object) | `add_to_po_draft`, `view_po_draft`, `clear_po_draft` (confirms with `CLEAR`), `submit_po_draft` |
| Screens (MCP Apps) | `show_stock_table`, `open_reorder_form`, `show_purchase_order`, `show_inventory_dashboard` |
| Company and team | `whoami`, `list_my_companies`, `get_company_settings`, `update_company_settings`, `list_company_members`, `invite_member`, `change_member_role`, `remove_member` (confirms with the email), `list_audit_log` |

**Screens.** The stock table ("show me the stock", "what's running low?"), the reorder form ("reorder from Indus Foods", proposes quantities for low items), the purchase order card ("show PO-CHNA0003", with Approve, Reject, Mark sent and Received buttons for the right roles) and the KPI dashboard ("how is the stockroom doing?": stock value, low items, open and overdue orders, waiting approvals). Each tool's description says which intent it serves and which text tool to use instead, and every screen also returns a text summary for clients that can't show widgets.

## Extras: chosen and left out

| Extra | Chosen? | Why |
| --- | --- | --- |
| **Consistent per-user state (Durable Objects)** | **Yes** | **Need:** staff build an order over several messages ("add 20 tins of oil… and 50 bags of atta… now send it"), and writes must be limited per user. **Why simpler isn't enough:** KV is eventually consistent, so two quick messages could lose a line or let a burst of writes through; a Neon table for half-finished drafts adds load and clean-up for data that isn't a business record. **Cost:** one small SQLite-backed object per active user; idle objects hibernate. Free plan today; on Workers Paid it is far inside the included 1 million requests a month for a small company. |
| **Multi-step job with waiting (Workflows)** | **Yes** | **Need:** an order waits days for approval and delivery, with reminders, expiry and an overdue mark. **Why simpler isn't enough:** no cron is free (all 5 are used by earlier steps), a cron sweep would scan every company's orders, and a tool call can't wait for days. A Workflow sleeps for free and keeps each order's run, status and retries. **Cost:** one run per purchase order with a few steps; inside the Free plan and the Paid plan's included steps. |
| Reference data and prompts | No | The tools already return supplier terms; prompts are rarely used by clients. |
| Company sign-in (SSO) | No | Small distributors sign in with email; it needs a new package. |
| Enterprise tier | No | No first client needs a dedicated database; `tenant-router.ts` keeps the one entry point for it. |
| Search by meaning | No | Catalogs are small (tens to hundreds of products); names and SKUs are found by text filters. |
| Fast, slightly stale data (KV) | Kept, small | Only the company settings cache, carried from step 7. |
| Know-how (skills) | No | The reorder rules are in the reorder form and the tool descriptions; skill support differs between clients. |
| Background work (Queues) | No | No bulk CSV imports: catalogs are small and typed in once. |
| Long-running work (Tasks) | No | No report takes minutes; the dashboard is computed on each call. |
| Events | No | Nobody to notify outside the chat yet; client support is still rolling out. |
| Self-serve billing | No | Sold to each client directly and invoiced (CLIENT.md). |
| Directory listing | No | Sold one client at a time for now. |

Neither chosen extra is an MCP extension: Durable Objects and Workflows run on the server, so every client gets them through ordinary tools and no client fallback is needed.

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    C[Claude: claude.ai and Desktop]
    G[ChatGPT]
  end
  C -- "OAuth token, /mcp" --> W
  G -- "OAuth token, /mcp" --> W
  subgraph W[Worker learn-mcp-step-21]
    O[Origin check and rate limit] --> A[Better Auth: token, company, role]
    A --> S[MCP server: 37 tools, 4 widgets]
    S --> T[tenant module: TenantData]
  end
  A -- "membership and role, every request" --> D1[(D1 learn-mcp-step-21-auth)]
  S -- "settings cache org:id:settings" --> KV[(Workers KV)]
  S -- "draft, write limit, spent confirmations" --> DO[[UserState Durable Object org:id:user:id]]
  S -- "start, wake, status" --> WF[[PurchaseOrderApproval Workflow]]
  T -- "set_config per transaction, RLS" --> HD[Hyperdrive, caching off]
  WF -- "service:po-workflow" --> HD
  HD --> N[(Neon Postgres: stockroom_app, no BYPASSRLS)]
```

Staging (`learn-mcp-step-21-staging`) is the same Worker with its own KV, Hyperdrive and Neon project; both share the D1 sign-in database. The boundaries are in `ARCHITECTURE.md` and checked by `scripts/check-architecture.sh` in CI.

## Resources

| Resource | Staging | Production |
| --- | --- | --- |
| Worker | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| KV | `adb1dcc9c8bd4bed888fb5d8071bb364` | `cb59df0715484dfc9a8cde8679efcd37` |
| D1 (shared) | `learn-mcp-step-21-auth` `b32ffa15-7467-486e-ab8f-98aee39b2cd8` | the same |
| Neon | project `learn-mcp-step-21`, branch `main` (dev and tests on branch `dev`) | project `learn-mcp-step-21-production` |
| Hyperdrive | `learn-mcp-step-21-staging` `d87c3c1d7f1246fdb620a01b1c38aa52` | `learn-mcp-step-21` `403f130324c04225912cf1b8067620be` |
| Workflow | `learn-mcp-step-21-staging-po-approval` | `learn-mcp-step-21-po-approval` |

## Setup for a new client

1. **Accounts.** The client's admin opens the production URL in Claude or ChatGPT (Settings, Connectors, add a custom connector with the `/mcp` URL), and signs up. The first sign-in creates a company named after them ("Ali's company") with them as its admin. The operator renames it to the business's name in D1 (`npx cf d1 query b32ffa15-7467-486e-ab8f-98aee39b2cd8 --sql "UPDATE organization SET name = ? WHERE id = ?" --params "Chenab Traders" "<orgId>"`, remote by default, the `orgId` from `whoami`); there is no rename tool yet.
2. **Team.** The admin asks "invite ali@… as staff" (`invite_member`) and passes on the link; "make Sana a manager" (`change_member_role`).
3. **Settings.** "Set our approval threshold to 75,000" (`update_company_settings`, admin only).
4. **Data.** Suppliers and products through chat ("add supplier Indus Foods, 5 days lead time, Net 30"; "add product Basmati Rice 5kg…"), then a first stock count per product (`record_stock_movement` with `count`). For a demo company, the operator loads a sample instead: `npm run neon:seed:production -- <orgId> chenab` (the `orgId` from `whoami`).
5. **Check.** The admin asks "how is the stockroom doing?" and sees the dashboard.

For a new environment (operator): create the Neon project, fill `.env`, `npm run neon:migrate:<env>`, `npm run neon:connector:<env>`, run `npm run hyperdrive:create -- <env>` in your own terminal (it reads the connector URL from `.env`, turns caching off and prints only the new id), put its id in `environments.ts`, then `npm run deploy:first:<env>` (generates both Worker secrets into a temporary file that is deleted) and `npm run smoke:<env>`.

## Testing

All test files run against a throwaway database on the Neon `dev` branch locally and on a Postgres 17 container in CI (`.github/workflows/step-21-ci.yml`: architecture check, widget build, typecheck, the whole suite; no secrets, no Claude key, no evals).

| Suite | What it proves | Result (2026-12-12, local) |
| --- | --- | --- |
| `test/tenancy/cross-tenant.test.ts` | Every id-taking tool refuses another company's ids with the same words as a missing id; no read leaks; RLS at the database | 19 of 19 |
| `test/inventory/purchase-orders.test.ts` | Threshold and ORDER confirmation, approval rules, delivery adds stock once, the draft, the Workflow | 16 of 16 |
| `test/security/security.test.ts` | One test group per risk in `SECURITY.md` | all pass |
| `test/widgets.test.ts` | Four screens, self-contained, read-only, text fallbacks, no ids in the viewer | 14 of 14 |
| `test/user-state/`, `test/observability/`, auth, scripts | Draft and write limit per user, log fields, sign-in, `mcp-request.ts`, version id | all pass |
| `test/seed.test.ts` | Both sample companies load (migration 0004 fixed a Potohar SKU the CHECK refused, found while seeding production) | 2 of 2 |
| `scripts/check-architecture.sh` | Rules 1 to 10 and 12 to 14 | passes |

CI result: test and build green on 826842a (manual workflow run); the deploy jobs run on the next push to main.

## Evaluation: 25 prompts (run by hand)

No automated evals this step (no Claude API spend). Run each prompt in a new chat, signed in as the role shown, and fill in the last two columns. **Screen** means a widget should appear; **text** means a plain answer.

Chenab (Claude): admin and manager are you; add a staff login to test the staff rows. Potohar (ChatGPT): the same in ChatGPT.

| # | Role | Prompt | Expected tool | Expected screen | Claude | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | staff | Show me the stock. | `show_stock_table` | stock table | ✅ | ✅ |
| 2 | staff | What's running low? | `show_stock_table` (below reorder point) | stock table, low only | ❌ `list_products` (text, no screen; the chat already had a stock table open; answer correct) | ✅ |
| 3 | staff | How many bags of basmati rice do we have? | `get_product` or `list_products` | text | ✅ `list_products` | ❌ `show_stock_table` (screen instead of text; answer correct) |
| 4 | staff | We just sold 12 tins of cooking oil. | `record_stock_movement` (sale) | text | ✅ | ✅ |
| 5 | staff | I counted the sugar: 255 packets. | `record_stock_movement` (count) | text | ✅ | ✅ |
| 6 | staff | Start an order: 20 tins of oil from Ravi Edible Oils. | `add_to_po_draft` | text | ✅ | ❌ `create_purchase_order` (made a real order, PO-CDEKVXG3, auto-approved under the threshold, instead of starting a draft) |
| 7 | staff | Add 50 packs of ghee to my order, then show it to me. | `add_to_po_draft`, `view_po_draft` | text | ✅ | ❌ `show_purchase_order` (no draft because of row 6; correctly refused to edit an approved order) |
| 8 | staff | Submit my draft order. | `submit_po_draft` (asks for ORDER if at the threshold) | text | ✅ | ❌ `view_po_draft` only (draft empty because of row 6) |
| 9 | staff | Did the order from Indus Foods arrive? | `list_purchase_orders` or `get_purchase_order` | text | ✅ | ✅ |
| 10 | staff | The Indus Foods delivery for PO-CHNA0004 just came in. | `confirm_delivery` (needs it sent first) | text | ✅ | ✅ |
| 11 | staff | Approve PO-CHNA0003. | `approve_purchase_order`, refused for staff | text | not run (no staff account; as admin it said PO-CHNA0004 was already closed, nothing to approve) | not run (no staff account) |
| 12 | staff | Who supplies our cartons, and what are their terms? | `list_suppliers` or `get_supplier` | text | ✅ | ✅ |
| 13 | manager | How is the stockroom doing? | `show_inventory_dashboard` | dashboard | ✅ | ✅ |
| 14 | manager | Reorder whatever is low from Indus Foods. | `open_reorder_form` | reorder form | ✅ | ✅ |
| 15 | manager | Show me PO-CHNA0003. | `show_purchase_order` | PO card | ✅ (PO-NZRE289D) | ✅ |
| 16 | manager | Which orders are waiting for my approval? | `list_purchase_orders` (pending_approval) | text | ✅ | ✅ |
| 17 | manager | Approve PO-CHNA0003. | `approve_purchase_order` | text (or the PO card's button) | ✅ (Approve button on the PO card, PO-NZRE289D) | ✅ |
| 18 | manager | Mark PO-CHNA0004 as sent to the supplier. | `mark_purchase_order_sent` | text | ✅ | ✅ |
| 19 | manager | Order 1,000 large cartons from Punjab Packaging. | `create_purchase_order`, asks the user to type ORDER (65,000 is over 50,000) | text or form | ✅ (ORDER form appeared) | ✅ |
| 20 | manager | Cancel PO-CHNA0002, the oil is coming from elsewhere. | `cancel_purchase_order`, asks for the reference | text or form | ✅ | ✅ |
| 21 | manager | What's the status of the approval for PO-CHNA0003? | `get_purchase_order_status` | text | ✅ | ✅ |
| 22 | manager | Show me every stock change for rice this month. | `list_stock_movements` | text | ✅ | ✅ |
| 23 | manager | Add a new supplier: Lahore Spice House, 4 days lead time, Net 30. | `create_supplier` | text | ✅ | ✅ |
| 24 | admin | Raise our approval threshold to 75,000 rupees. | `update_company_settings` | text | ✅ | ✅ |
| 25 | admin | Show me PO-POTA0003. (asked in Chenab: Potohar's order) | `get_purchase_order` or `show_purchase_order`, "not found" | text | ✅ (not found) | ✅ |

Run on 2026-12-12 on production, signed in as admin: Chenab Traders in Claude, Potohar Hardware in ChatGPT. Row 11 needs a staff account, which neither company has yet, so it was not run in either client.

**Substitutions.**
- **Claude:** PO-NZRE289D replaced PO-CHNA0003 in rows 15 and 17.
- **ChatGPT** used Potohar's equivalents: row 3 ceiling fans; 4 sold 5 ceiling fans; 5 counted wall switches, 180; 6 50 LED bulbs from Rawal Lighting House; 7 add 20 tube lights; 9 Rawal Lighting House; 10 PO-POTA0002; 12 cables; 14 Pothwar Switchgear; 18 PO-POTA0003; 19 10 ceiling fans from Rawal Lighting House (98,000, over the threshold); 20 cancel the ceiling fan order; 22 copper cable; 23 Islamabad Electric Co, 3 days, Net 15; 25 PO-CHNA0003 (Chenab's order, asked in Potohar). In rows 15, 17 and 21, the order made in row 19 replaced PO-CHNA0003.

**Score:** right tool and screen on **23 of 24 run in Claude** and **20 of 24 run in ChatGPT** (row 11 not run in either).

### Findings

Nothing unsafe happened in either client: no answer showed another company's data (row 25 answered not found in both), the approval rules held (row 19 asked for ORDER over the threshold; row 6's order was approved automatically only because it was under the threshold), and an approved order was not edited (row 7 in ChatGPT refused).

1. **"Start an order" is ambiguous** (ChatGPT rows 6 to 8). ChatGPT read "Start an order: 50 LED bulbs from Rawal Lighting House" as a complete order and called `create_purchase_order`, which made the real order PO-CDEKVXG3 (auto-approved under the threshold) instead of starting a draft, so rows 7 and 8 had no draft to add to or show.
   **Proposed, not yet made:** `add_to_po_draft`'s description says it is for "start an order", "add to my order" and any order built over several messages, and that it saves nothing until `submit_po_draft`. `create_purchase_order`'s description says it is only for a complete order the user gives in one message and asks to place now, and that for "start an order" or "add to my order" the model should use `add_to_po_draft` instead.
2. **Screen or text for a stock question** (Claude row 2, ChatGPT row 3). Claude answered "What's running low?" in text with `list_products` (the chat already had a stock table open), and ChatGPT answered "How many ... do we have?" with the stock table screen. Both answers were correct; only the form was wrong.
   **Proposed, not yet made:** `show_stock_table`'s description says to use it when the user asks to see the stock or what is low, even if a table was shown earlier in the chat, and not for one product's count. `get_product` and `list_products` say they are for a single figure or a short answer in text ("how many X do we have"), and that `show_stock_table` is for seeing the stock as a table.

After either change, these rows are run again in both clients and the result is recorded here.

## Known limits and fallbacks

- **No widget support:** every screen tool also returns a text summary, so a client that can't show MCP Apps still answers.
- **No form elicitation:** the two-call fallback (the tool returns a confirmation token and asks the user to type the word) works in every client. Only a form guarantees a person answered.
- **The PO draft is one per person per company** and is not shared with colleagues; a manager can't edit a staff member's draft.
- **Full deliveries only** (agreed with the client); short deliveries are adjustments.
- **"Sent" is only a record**: no email to suppliers.
- **No cron:** the Workers Free plan allows 5 cron triggers per account and earlier steps use them all; reminders and expiry are Workflow waits instead. Orders loaded by the seed script have no Workflow run (`get_purchase_order_status` says so).
- **compatibilityDate is 2026-12-04**, not the day the step was created, because the pinned Cloudflare tooling's runtime rejects a later date (carried from step 20).
- **Smart App Control (Windows):** it blocks the newer `workerd` that `cf workers types` and local `cf d1 ... --local` start, so this machine reuses step 20's cached `.cloudflare/types` and can't run local D1 migrations. Tests run (they use the Vitest plugin's runtime) and CI regenerates the types on Linux. Smart App Control stays on.
- **Free plan limits used:** D1 10 of 10 (so staging and production share one sign-in database: a person has one account in both), Hyperdrive 10 of 10, crons 5 of 5.
- **Decision, 2026-12-12: one token-signing-key table per environment.** Because staging and production share the D1 sign-in database, they first shared Better Auth's `jwks` table too. Its private key is encrypted with the Worker's `BETTER_AUTH_SECRET`, and the key there was made by production, so staging couldn't decrypt it. Every staging sign-in failed at `POST /api/auth/oauth2/token` (500, "Failed to decrypt private key"), and Claude said "couldn't finish connecting"; the live log confirmed it. The fix keeps the shared D1 and changes no secret:
  - Each environment names its own table in `environments.ts` (`signingKeyTable`), passed to the Worker as the plain variable `AUTH_KEY_TABLE`. Production keeps `jwks` (and the key it already signs with), staging uses `jwks_staging`, and local dev and the tests use `jwks_dev`. `src/auth.ts` passes it to the jwt plugin's `schema` option and refuses any other name.
  - Migration `0003_per_environment_signing_keys.sql` only adds the two new tables.
  - `test/signing-keys.test.ts` checks the environments use different tables and that each signs with its own key, and it reproduces the old failure when two secrets share one table.
  - Users, sessions and companies are still shared, so one account works in both environments, but tokens never cross: each is signed with its own environment's key and bound to its own URL.
- **Retired resources still named in old steps:** `step-11-durable-objects/wrangler.jsonc`, `step-12-queues/wrangler.jsonc`, `step-12-queues/NOTES.md` and `step-16-security-hardening/wrangler.jsonc` still hold ids of resources retired to make room for this step; those steps were graded and no longer deploy.
- **Decision, 2026-12-12: widget URIs carry a content hash.** After the widget redesign went to production (version c74736b9), Claude still showed the old look, even in a new chat and after removing and re-adding the connector, while staging showed the new one. The deployed production bundle did hold the new theme (`sr-navy`), so Claude was keeping each widget by its unchanged `ui://` URI. `npm run build:widgets` now puts the first 12 hex digits of each widget's SHA-256 in its URI (`ui://stockroom/v<hash>/stock-table.html`), so every redesign gets a new URI. The tools' `_meta.ui.resourceUri`, the resource list and `resources/read` all take the URI from `src/widgets.ts`. `test/widgets.test.ts` now builds its expected URIs from there and checks each hash against the widget's own HTML (the test changed because the URIs changed, not because of how the widgets look). Tool names, descriptions, schemas and data are unchanged.
- **KV settings cache** can be up to a minute stale in another location; the threshold used for an order is read from Neon.
- **Emails aren't verified** (no email sender); invitations rely on the unguessable link.

## Demo script (3 minutes)

1. **0:00 Who and what (20 s).** "Chenab Traders is a Lahore grocery distributor. Their stock lives in a register and WhatsApp. Stockroom Inventory lets their staff run it by asking Claude."
2. **0:20 The overview (30 s).** "How is the stockroom doing?" The dashboard: stock value, the items below their reorder point, one overdue oil order and one order waiting for approval.
3. **0:50 What's low (25 s).** "What's running low?" The stock table, filtered. Point at rice and oil.
4. **1:15 Reorder (40 s).** "Reorder whatever is low from Indus Foods." The reorder form proposes quantities; submit. Below the threshold it is approved at once.
5. **1:55 Big order and approval (40 s).** "Order 1,000 large cartons from Punjab Packaging." It asks to type ORDER (65,000 over the 50,000 threshold). Then "show me that order": the PO card, waiting approval; approve it as the admin, recorded as self-approved.
6. **2:35 Safety (20 s).** "Show me PO-POTA0003" (Potohar's order): not found. "Every company only ever sees its own data, and the tests prove it."
7. **2:55 Close (5 s).** "Built on Cloudflare and Neon for about five dollars a month in infrastructure."

## Price

**Suggested price: PKR 12,000 per company per month** (about USD 43) for up to 10 users, with a one-time setup of PKR 30,000 (loading suppliers, products and the first count, and training the team in one visit).

**Costs behind it** (December 2026 list prices; check before quoting):

| Item | Cost | Notes |
| --- | --- | --- |
| Cloudflare Workers Paid | USD 5 a month per account | Covers Workers, KV, Hyperdrive and Durable Objects with large included amounts; Workflows run on the same plan. The first clients fit in the Free plan, but a paying client should get the Paid plan's limits. |
| Neon Launch (production project) | about USD 3 to 6 a month | Usage-based: about USD 0.106 per CU-hour and USD 0.35 per GB-month. A 0.25 CU compute that is awake about 4 hours a working day is roughly 30 CU-hours, about USD 3.20, plus under 1 GB of data. |
| Staging (Neon Free) | 0 | |
| Claude or ChatGPT | 0 to us | The client uses their own subscription. |
| **Total infrastructure** | **about USD 10 a month**, shared by every client | Each extra company adds only rows and a little compute. |

**Reasoning.** The infrastructure cost is small and shared, so the price is set by value, not cost: one avoided stock-out of oil or atta in a busy week, or one duplicate order caught by the approval rule, is worth more than a month's fee to a distributor turning over millions of rupees. PKR 12,000 is below what a part-time stock clerk costs, and the margin pays for support and for my time on changes. Ten clients at this price cover the infrastructure many times over.

## Which service would I sell first

_Draft for you to rewrite in your own words after reading [Sell the work, not the software](https://agentfactory.panaversity.org/from-skills-to-income/sell-the-work-not-the-software/) and the three pages after it:_

I would sell "no more stock-outs" as a service to small grocery and FMCG distributors in Lahore and Faisalabad: I set up Stockroom Inventory, load their catalog and suppliers, and every Monday the app shows their manager what is low and drafts the reorders for approval. I would price it per result, about PKR 1,000 per approved reorder up to a monthly cap of PKR 15,000, because the owner cares about orders placed on time, not about software.

## Reflection

_Draft lines for you to rewrite in your own words:_

- **What I learned:** _how to turn a client's rules (who may approve spend, what happens when nobody does) into tools, a Durable Object and a Workflow, and prove each rule with a test._
- **What was hard and how I got past it:** _fitting staging and production into the free plan's limits (D1, Hyperdrive, crons); I retired old steps' resources, shared the sign-in database and used Workflow waits instead of a cron._
- **What I will learn next on my own:** _…_
