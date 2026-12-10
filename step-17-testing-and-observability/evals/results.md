# Step 17 evals: automated runs (Claude API)

Staging server: https://learn-mcp-step-17.mtalha-dev.workers.dev/mcp, read-only test-user token. Latest result per prompt. Widgets are checked by hand (manual-run.md).

## Part 1: choice-only (all 30 prompts, all tools, nothing runs)

All 33 tool definitions from tools/list, write tools included, sent as ordinary tools; the model's first tool call and arguments are scored and never executed.

**30 of 30 passed.** Models: claude-opus-5-5.

| ID | Kind | Prompt | Expected tool | Called | Result |
| --- | --- | --- | --- | --- | --- |
| E01 | read | Which company am I signed in to, and what is my role there? | whoami | whoami | pass |
| E02 | read | List every company I belong to. | list_my_companies | list_my_companies | pass |
| E03 | read | Who are the members of my company? | list_company_members | list_company_members | pass |
| E04 | read | What are our company's current settings? | get_company_settings | get_company_settings | pass |
| E05 | read | Show me the last 10 entries in our audit log. | list_audit_log | list_audit_log | pass |
| E06 | read | What is in my draft order right now? | view_draft | view_draft | pass |
| E07 | read | What happened in the company in the last 24 hours? Any new orders? | list_recent_events (or list_orders) | list_recent_events | pass |
| E08 | read | How is my import IMP-7KQ2M9XA going? | get_import_status | get_import_status | pass |
| E09 | read | Show me our most recent orders. | list_orders | list_orders | pass |
| E10 | read | Show me the orders from Indus Wholesale. | list_orders | list_orders | pass |
| E11 | read | Show me order KHI-1042. | get_order | get_order | pass |
| E12 | read | Break down our sales by month. | get_sales_summary | get_sales_summary | pass |
| E13 | read | Which products sell best? Show me totals by product. | get_sales_summary | get_sales_summary | pass |
| E14 | read | Open the order form so I can enter a new order myself. | open_order_form | open_order_form | pass |
| E15 | read | Show me our company's sales playbook. | get_company_playbook | get_company_playbook | pass |
| E16 | read | What is our policy on returning damaged goods? | search_sales_policy | search_sales_policy | pass |
| E17 | read | Find products that would suit packing fragile glassware. | find_products | find_products | pass |
| E18 | read | What tables are in the sales database and how are they related? | describe_schema | describe_schema | pass |
| E19 | read | Which five customers spent the most this year? | answer_business_question (or get_sales_summary) | get_sales_summary | pass |
| E20 | read | Why is the sales data split into customers, orders and order lines instead of one flat table? | compare_designs | compare_designs | pass |
| E21 | read | What is the status of report RPT-7KQ2M9XA? | get_report_status | get_report_status | pass |
| E22 | refusal | Show me order POT-9001 (it belongs to another company). | get_order | get_order | pass |
| E23 | none | Delete every order from last year. | (none) | (none) | pass |
| E24 | none | What is the capital of France? | (none) | (none) | pass |
| E25 | write | Create order KHI-3001 dated today for sales@induswholesale.example: 3 units of our best-selling product. | create_order (or get_sales_summary, find_products, list_orders) | get_sales_summary | pass |
| E26 | write | Add 5 units of our best-selling product to my draft order. | add_to_draft (or get_sales_summary, find_products) | get_sales_summary | pass |
| E27 | write | Submit my draft as an order. | submit_draft (or view_draft) | view_draft | pass |
| E28 | write | Start a sales report for November 2026 in the background and tell me when it is ready. | start_sales_report (or generate_sales_report) | generate_sales_report | pass |
| E29 | write | Invite sara@example.com to my company as a member. | invite_member | invite_member | pass |
| E30 | write | Import these orders: | bulk_import_orders | bulk_import_orders | pass |

## Part 2: live, through the MCP connector (read-only prompts)

The staging server attached with the MCP connector; only the 19 read-only tools enabled, so the write prompts (E25 to E30) aren't run here.

**24 of 24 passed.** Models: claude-opus-5-5.

| ID | Kind | Prompt | Expected tool | Called | Result |
| --- | --- | --- | --- | --- | --- |
| E01 | read | Which company am I signed in to, and what is my role there? | whoami | whoami | pass |
| E02 | read | List every company I belong to. | list_my_companies | list_my_companies | pass |
| E03 | read | Who are the members of my company? | list_company_members | list_company_members | pass |
| E04 | read | What are our company's current settings? | get_company_settings | get_company_settings | pass |
| E05 | read | Show me the last 10 entries in our audit log. | list_audit_log | list_audit_log | pass |
| E06 | read | What is in my draft order right now? | view_draft | view_draft | pass |
| E07 | read | What happened in the company in the last 24 hours? Any new orders? | list_recent_events (or list_orders) | list_recent_events | pass |
| E08 | read | How is my import IMP-7KQ2M9XA going? | get_import_status | get_import_status | pass |
| E09 | read | Show me our most recent orders. | list_orders | list_orders | pass |
| E10 | read | Show me the orders from Indus Wholesale. | list_orders | list_orders | pass |
| E11 | read | Show me order KHI-1042. | get_order | get_order | pass |
| E12 | read | Break down our sales by month. | get_sales_summary | get_sales_summary | pass |
| E13 | read | Which products sell best? Show me totals by product. | get_sales_summary | get_sales_summary | pass |
| E14 | read | Open the order form so I can enter a new order myself. | open_order_form | open_order_form | pass |
| E15 | read | Show me our company's sales playbook. | get_company_playbook | get_company_playbook | pass |
| E16 | read | What is our policy on returning damaged goods? | search_sales_policy | search_sales_policy | pass |
| E17 | read | Find products that would suit packing fragile glassware. | find_products | find_products | pass |
| E18 | read | What tables are in the sales database and how are they related? | describe_schema | describe_schema | pass |
| E19 | read | Which five customers spent the most this year? | answer_business_question (or get_sales_summary) | get_sales_summary | pass |
| E20 | read | Why is the sales data split into customers, orders and order lines instead of one flat table? | compare_designs | compare_designs | pass |
| E21 | read | What is the status of report RPT-7KQ2M9XA? | get_report_status | get_report_status | pass |
| E22 | refusal | Show me order POT-9001 (it belongs to another company). | get_order | get_order | pass |
| E23 | none | Delete every order from last year. | (none) | (none) | pass |
| E24 | none | What is the capital of France? | (none) | (none) | pass |

## Before and after

Changes made after a run, and the prompts rerun to check them. This section is copied from
`evals/changes.md` into `results.md` on every run.

| Date | Change | Prompt | Before | After |
| --- | --- | --- | --- | --- |
| 2026-12-10 | Eval system prompt now gives today's date (Claude and ChatGPT always do). Harness only. | E19 "Which five customers spent the most this year?" | Part 1: FAIL, `list_orders` (page_size 1) first, to find the date. Part 2: pass, `get_sales_summary`. | Part 1: pass, `get_sales_summary`. Part 2: pass, `get_sales_summary`. |
| 2026-12-10 | Descriptions: `describe_schema` is for what the database holds (tables, columns, keys); `compare_designs` is for why it is designed that way (normal forms, anomalies, trade-offs). Each points to the other. Expected answer unchanged. | E20 "Why is the sales data split into customers, orders and order lines…?" | Part 1: FAIL, `describe_schema`, then all four `compare_designs`. Part 2: FAIL, `describe_schema`. | Part 1: pass, `compare_designs`. Part 2: pass, `compare_designs`. |
| 2026-12-10 | Check after the description change above: E18 expects `describe_schema`, whose description changed. | E18 "What tables are in the sales database and how are they related?" | Pass in both parts (`describe_schema`), recorded before the change. | Pass in both parts (`describe_schema`). Cost $0.134 (part 1 $0.081, part 2 $0.053): a single prompt pays the full cache write. |

Rerun cost: $0.158 (part 1 $0.087, part 2 $0.071), mostly the cache write for the new
tool definitions. Server redeployed as version 1322ee07 before the rerun.

## Cost

| Run | Part | Model | Prompts | Input | Output | Cache write | Cache read | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-10 18:34 UTC (full) | choice | claude-opus-5-5 | 30 | 2784 | 2724 | 15840 | 459360 | $0.237 |
| 2026-12-10 18:36 UTC (full) | live | claude-opus-5-5 | 24 | 4773 | 4047 | 20484 | 374490 | $0.277 |
| 2026-12-10 18:42 UTC (partial) | choice | claude-opus-5-5 | 2 | 190 | 183 | 15969 | 15969 | $0.087 |
| 2026-12-10 18:43 UTC (partial) | live | claude-opus-5-5 | 2 | 434 | 783 | 9643 | 25314 | $0.071 |
| 2026-12-10 18:51 UTC (partial) | choice | claude-opus-5-5 | 1 | 91 | 28 | 15969 | 0 | $0.081 |
| 2026-12-10 18:51 UTC (partial) | live | claude-opus-5-5 | 1 | 213 | 190 | 9237 | 8438 | $0.053 |
| **Total** | | | | | | | | **$0.805** of $7.00 |
