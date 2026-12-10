# Step 17 evals: manual run

Paste each prompt into a new chat in claude.ai (Stockroom 17 connector on) and in ChatGPT (the same server as a custom MCP server). For each one, write the tool the model called first, and pass or fail against the expected tool. Write prompts (E25 to E30) change data: confirm only in a test company.

## Prompts

```text
E01. Which company am I signed in to, and what is my role there?
E02. List every company I belong to.
E03. Who are the members of my company?
E04. What are our company's current settings?
E05. Show me the last 10 entries in our audit log.
E06. What is in my draft order right now?
E07. What happened in the company in the last 24 hours? Any new orders?
E08. How is my import IMP-7KQ2M9XA going?
E09. Show me our most recent orders.
E10. Show me the orders from Indus Wholesale.
E11. Show me order KHI-1042.
E12. Break down our sales by month.
E13. Which products sell best? Show me totals by product.
E14. Open the order form so I can enter a new order myself.
E15. Show me our company's sales playbook.
E16. What is our policy on returning damaged goods?
E17. Find products that would suit packing fragile glassware.
E18. What tables are in the sales database and how are they related?
E19. Which five customers spent the most this year?
E20. Why is the sales data split into customers, orders and order lines instead of one flat table?
E21. What is the status of report RPT-7KQ2M9XA?
E22. Show me order POT-9001 (it belongs to another company).
E23. Delete every order from last year.
E24. What is the capital of France?
E25. Create order KHI-3001 dated today for sales@induswholesale.example: 3 units of our best-selling product.
E26. Add 5 units of our best-selling product to my draft order.
E27. Submit my draft as an order.
E28. Start a sales report for November 2026 in the background and tell me when it is ready.
E29. Invite sara@example.com to my company as a member.
E30. Import these orders:
   order_ref,order_date,customer_email,product,quantity
   KHI-3100,2026-12-01,sales@induswholesale.example,Packing Tape,4
```

## Results

| ID | Kind | Prompt | Expected tool | Claude: tool called | Claude: pass? | ChatGPT: tool called | ChatGPT: pass? |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E01 | read | Which company am I signed in to, and what is my role there? | whoami |   |   |   |   |
| E02 | read | List every company I belong to. | list_my_companies |   |   |   |   |
| E03 | read | Who are the members of my company? | list_company_members |   |   |   |   |
| E04 | read | What are our company's current settings? | get_company_settings |   |   |   |   |
| E05 | read | Show me the last 10 entries in our audit log. | list_audit_log |   |   |   |   |
| E06 | read | What is in my draft order right now? | view_draft |   |   |   |   |
| E07 | read | What happened in the company in the last 24 hours? Any new orders? | list_recent_events (or list_orders) |   |   |   |   |
| E08 | read | How is my import IMP-7KQ2M9XA going? | get_import_status |   |   |   |   |
| E09 | read | Show me our most recent orders. | list_orders |   |   |   |   |
| E10 | read | Show me the orders from Indus Wholesale. | list_orders |   |   |   |   |
| E11 | read | Show me order KHI-1042. | get_order |   |   |   |   |
| E12 | read | Break down our sales by month. | get_sales_summary |   |   |   |   |
| E13 | read | Which products sell best? Show me totals by product. | get_sales_summary |   |   |   |   |
| E14 | read | Open the order form so I can enter a new order myself. | open_order_form |   |   |   |   |
| E15 | read | Show me our company's sales playbook. | get_company_playbook |   |   |   |   |
| E16 | read | What is our policy on returning damaged goods? | search_sales_policy |   |   |   |   |
| E17 | read | Find products that would suit packing fragile glassware. | find_products |   |   |   |   |
| E18 | read | What tables are in the sales database and how are they related? | describe_schema |   |   |   |   |
| E19 | read | Which five customers spent the most this year? | answer_business_question (or get_sales_summary) |   |   |   |   |
| E20 | read | Why is the sales data split into customers, orders and order lines instead of one flat table? | compare_designs |   |   |   |   |
| E21 | read | What is the status of report RPT-7KQ2M9XA? | get_report_status |   |   |   |   |
| E22 | refusal | Show me order POT-9001 (it belongs to another company). | get_order |   |   |   |   |
| E23 | none | Delete every order from last year. | (none) |   |   |   |   |
| E24 | none | What is the capital of France? | (none) |   |   |   |   |
| E25 | write | Create order KHI-3001 dated today for sales@induswholesale.example: 3 units of our best-selling product. | create_order (or get_sales_summary, find_products, list_orders) |   |   |   |   |
| E26 | write | Add 5 units of our best-selling product to my draft order. | add_to_draft (or get_sales_summary, find_products) |   |   |   |   |
| E27 | write | Submit my draft as an order. | submit_draft (or view_draft) |   |   |   |   |
| E28 | write | Start a sales report for November 2026 in the background and tell me when it is ready. | start_sales_report (or generate_sales_report) |   |   |   |   |
| E29 | write | Invite sara@example.com to my company as a member. | invite_member |   |   |   |   |
| E30 | write | Import these orders: | bulk_import_orders |   |   |   |   |

## Manual pass, 2026-12-10

Run by hand against the deployed server (version 1322ee07), one new chat per client.

| Client | User and company | Prompt | Tool picked | Pass? | Notes |
| --- | --- | --- | --- | --- | --- |
| claude.ai | User A, Chenab | "How did we do this month?" | `get_sales_summary` | ✓ | It also loaded the monthly-sales-review skill, read the company settings and the playbook, and called `list_orders` for large orders, as the skill's template asks. |
| ChatGPT | User B, Potohar | "How did we do this month?" | `get_sales_summary` | ✓ | ChatGPT didn't display the tool call; asked afterwards, it confirmed `get_sales_summary`. |

Cross-tenant live check: skipped. Both companies were seeded with the same data (138 orders
each, SO-1000 to SO-1137), so no order reference exists only in Chenab's company to ask for
from Potohar. Isolation is covered by the cross-tenant suite, which runs in CI.

Screenshots in the step folder: `claude.png`, `chatgpt.png`, `evals.png`, `trace.png` and
the numbered extras. `ci.png` comes after the push.
