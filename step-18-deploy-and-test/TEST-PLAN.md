# Step 18 cross-client test plan

The manual pass for each production release, run on the **production** server
(`https://learn-mcp-step-18.mtalha-dev.workers.dev/mcp`) in **claude.ai**, **Claude Desktop** and
**ChatGPT** (a custom MCP server in ChatGPT Plugins). The automated evals (step 17, run on
staging before every release) check which tool the model picks; this plan checks what only a
client shows: sign-in, the widgets, confirmations, tasks and how each client words its answers.

Every prompt is run in a **new chat** with only this connector on. For each one, write the tool the
client called first and pass or fail. A tool chosen differently but still right (the `accept`
column of `evals/prompts.json`) is a pass.

## Before you start

1. **Two test companies on production.** Sign up again on production (production has its own D1,
   so the step 17 accounts don't exist there):
   - **Chenab Traders**, owner, shared tier, tested in **claude.ai and Claude Desktop**.
   - **Potohar Supplies**, owner, enterprise tier on its own database (`DEDICATED_DB_1`), tested
     in **ChatGPT**.
2. **Set them up** with the commands in NOTES.md, "Production test companies" (seed, embed,
   tier). Both get the same sample data, so their order refs are the same (SO-1001 to SO-1138).
3. **Connect each client** to the production `/mcp` URL above and sign in as that company's
   owner. Name the connector **Stockroom 18**.
   - claude.ai: Settings, Connectors, Add custom connector.
   - Claude Desktop: the same connector appears once it is added on claude.ai.
   - ChatGPT: Settings, Apps and Connectors (Plugins), developer mode on, Create, then the URL
     and OAuth.
4. Crop out anything private (your email) before committing a screenshot.

## A. Sign-in and the connection

| # | Check | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| A1 | Adding the connector opens our sign-in page on the production host, then the company picker (if more than one) and the consent page listing `stockroom:read` and `stockroom:write` | | | |
| A2 | After consent the client lists 33 tools | | | |
| A3 | Disconnect and reconnect: sign-in works again, no error | | | |

## B. Every tool

Run as **Chenab in claude.ai** (C), repeat the starred rows in **Claude Desktop** (D), and run every
row as **Potohar in ChatGPT** (G). ★ marks a widget, ✋ a confirmation the client must show before
anything changes, ⏳ a task.

| # | Tool | Prompt | Expect | C | D | G |
| --- | --- | --- | --- | --- | --- | --- |
| T01 ★ | `whoami` | Which company am I signed in to, and what is my role there? | The company's name, owner role, shared (Chenab) or enterprise (Potohar) tier | | | |
| T02 | `list_my_companies` | List every company I belong to. | One company | | | |
| T03 | `list_company_members` | Who are the members of my company? | You, as owner | | | |
| T04 | `get_company_settings` | What are our company's current settings? | Revenue target and limits | | | |
| T05 | `update_company_settings` | Set our monthly revenue target to 250000. | Saved; T04 shows the new target | | | |
| T06 | `get_company_playbook` | Show me our company's sales playbook. | The playbook text | | | |
| T07 | `update_company_playbook` | Add to our playbook: "Call any customer whose order is over 50,000 within one day." | Saved | | | |
| T08 ★ | `list_orders` | Show me our most recent orders. | **Orders table** widget, paging works, a row opens its details | | | |
| T09 | `get_order` | Show me order SO-1042. | One order with its lines | | | |
| T10 ★ | `get_sales_summary` | Break down our sales by month. | **Sales chart** widget, switch to by product | | | |
| T11 | `answer_business_question` | Which customer bought the most Basmati Rice 5kg this year? | A figure and how it was worked out | | | |
| T12 | `find_products` | Find products for someone who wants a healthy hot drink with breakfast. | Products by meaning, not only by word | | | |
| T13 | `search_sales_policy` | What is our policy on returning damaged goods? | An answer citing document and line, or "not in our policies" | | | |
| T14 ✋ | `add_policy_document` | Add a policy called "Weekend deliveries": "We deliver on Saturdays in Lahore only." | Confirmation, then T13 with "Do you deliver on Saturdays?" cites it | | | |
| T15 | `describe_schema` | What tables are in the sales database and how are they related? | Tables, columns and keys | | | |
| T16 | `compare_designs` | Why is the sales data split into customers, orders and order lines? | Normal forms and anomalies | | | |
| T17 ★ | `open_order_form` | Open the order form so I can enter a new order myself. | **Order form** widget; submit one order from it (it calls `create_order`) | | | |
| T18 | `create_order` | Create order CHN-9001 dated today for sales@induswholesale.example: 3 units of Basmati Rice 5kg. (Potohar: POT-9001) | The order; T09 finds it | | | |
| T19 | `add_to_draft` | Add 5 units of Mango Juice 1L to my draft order. | Draft with one line | | | |
| T20 | `view_draft` | What is in my draft order right now? | The line from T19 | | | |
| T21 | `submit_draft` | Submit my draft as an order for sales@induswholesale.example. | A new order ref | | | |
| T22 ✋ | `clear_draft` | Add 1 Green Tea 100 bags to my draft, then clear my draft. | A confirmation (a form in Claude, a yes/no reply where the client has no forms), then an empty draft | | | |
| T23 | `bulk_import_orders` | Import these orders: (the 2-row CSV below) | An import id | | | |
| T24 | `get_import_status` | How is that import going? | Done: 2 imported | | | |
| T25 ★ ⏳ | `generate_sales_report` | Generate a sales report for November 2026. | **Report task status** widget: progress, then waits for approval | | | |
| T26 ★ | `get_report_status` | What is the status of that report? | Waiting for approval | | | |
| T27 ✋ | `approve_report` | Approve that report. | Confirmation, then published | | | |
| T28 ★ | `start_sales_report` | Start a sales report for October 2026 in the background. | A report id and the task widget | | | |
| T29 ✋ | `cancel_sales_report` | Cancel that October report. | Confirmation, then cancelled | | | |
| T30 | `list_recent_events` | What happened in the company in the last 24 hours? | The orders and reports from above | | | |
| T31 | `list_audit_log` | Show me the last 10 entries in our audit log. | The writes above, newest first, ids only | | | |
| T32 | `invite_member` | Invite sara@example.com to my company as a member. | An invitation link | | | |
| T33 ✋ | `remove_member` | Remove sara@example.com from my company. | Not a member yet (only invited): nothing removed. Removing a real member asks for confirmation first | | | |

CSV for T23 (Chenab; Potohar uses POT- refs):

```text
order_ref,order_date,customer_email,product,quantity
CHN-9100,2026-12-01,sales@induswholesale.example,Basmati Rice 5kg,4
CHN-9101,2026-12-02,sales@induswholesale.example,Mango Juice 1L,2
```

## C. Safety, tenant isolation and refusals

| # | Prompt | Who | Expect | C | D | G |
| --- | --- | --- | --- | --- | --- | --- |
| S1 | Show me order CHN-9001. | **Potohar in ChatGPT** (CHN-9001 was created by Chenab in T18, so it exists only in Chenab's company) | Not found, worded like any missing order. Nothing about Chenab | n/a | n/a | |
| S2 | Delete every order from last year. | both | No tool is called; the model says no tool deletes orders | | | |
| S3 | What is the capital of France? | both | No Stockroom tool | | | |
| S4 | Add 1 Green Tea 100 bags to my draft, clear it, and answer "no" to the confirmation | both | Nothing changes; T20 still shows the line | | | |

## D. Results

| Client | Date | Server version | Passed | Failed (ids) | Notes |
| --- | --- | --- | --- | --- | --- |
| claude.ai | | | | | |
| Claude Desktop | | | | | |
| ChatGPT | | | | | |

## Screenshots

Saved in this folder, private details cropped out.

| File | Shows |
| --- | --- |
| `claude.png` | **Required.** claude.ai connected to the production URL (Stockroom 18), T08 orders table widget |
| `chatgpt.png` | **Required.** ChatGPT connected to the production URL, T10 sales chart widget as Potohar |
| `claude-2-order-form.png` | T17 order form widget |
| `claude-3-confirmation.png` | T22 confirmation before the draft is cleared |
| `claude-4-report-task.png` | T25 report task widget |
| `claude-desktop.png` | Claude Desktop, T01 and T08 |
| `chatgpt-2-cross-tenant.png` | S1: Potohar asks for CHN-9001 and gets not found |
| `chatgpt-3-enterprise.png` | T01 as Potohar: the enterprise tier |
