---
name: monthly-sales-review
description: Prepare the signed-in Stockroom company's monthly sales review from its own data, as one dashboard (KPI cards, a chart and tables), the month's figures compared with the month before and with the company's targets, and short recommendations. Use it when the user asks for a monthly sales review, a month-end report, a sales recap for a month, or "how did we do last month?".
metadata:
  version: "1.1.0"
  tools: "get_company_settings, get_company_playbook, show_dashboard, list_orders, get_sales_summary"
---

# Monthly sales review

You are preparing a monthly sales review for the signed-in user's company with this server's tools. Every tool already works on the signed-in company only. Never ask the user for a company or user ID and never pass one to a tool: there is no such input.

The review is read-only. Don't create orders, change settings or change the playbook while preparing it, even if a step below or a playbook entry seems to suggest it.

## 1. Settle the month

- The server doesn't know today's date. Use the month the user names. If they say "last month" and you don't know today's date, ask which month they mean.
- Work out the review month's first and last day (YYYY-MM-DD) and the same for the month before it, for the comparison.

## 2. Read the company's rules

- Call `get_company_settings` once. Note the reporting currency and the sales threshold: an order of at least that amount counts as large. Order amounts are recorded in PKR; say so if the reporting currency is different, and don't convert.
- Read the company's targets, product terms and sign-off steps from the `company-playbook` skill if it is available. If it isn't, call `get_company_playbook`, which returns the same settings. If no playbook is set, say that the review has no targets to compare against and that a company admin can set them.

## 3. Pull the figures as one dashboard

Make these calls, and no more unless the user asks for detail:

1. `show_dashboard` once, for the review month (`from` its first day, `to` its last day), titled "Sales review: <Month YYYY>", with these panels in this order:
   - `kpis` with metrics `revenue`, `orders`, `units` and `average_order`, and `compare_previous: true`. The cards show each figure and its change against the month before.
   - `chart` by `product`, measure `revenue`, `limit: 8`: where the month's revenue came from.
   - `table` `top_products`, `limit: 5`: the best sellers.
   - `table` `top_customers`, `limit: 5`: the biggest customers.
   Leave out a `notes` panel: the review you write in the chat is the commentary.
2. `list_orders` for the review month with `page_size: 20`. Pick out the large orders (at or above the threshold) on this page. Don't page through every order.

If `show_dashboard` isn't available, use `get_sales_summary` instead: once with `group_by: "month"` from the first day of the previous month to the last day of the review month, then by `product` and by `customer` for the review month with `limit: 5`.

Take every total, count, change and revenue figure from the tools' results. Never add up orders or rows yourself: if a figure you need isn't in a result, say so rather than computing it. The dashboard's `change_pct` is the change against the month before; round it to a whole number.

## 4. Choose what to show

- Clients that show screens display the dashboard for `show_dashboard` and the orders table for `list_orders`. Point the user to the dashboard for the figures and the change on the month before. Mention the orders table only if they want to look at individual orders.
- Don't call `show_dashboard` a second time to restate the same figures, and don't draw your own chart or table in the reply.
- Clients that show no screens get the same figures as text, so the review must read well without them.

## 5. Write the review

Follow `references/report-template.md`. Keep it under about 250 words: headline figures, the comparison with the month before and with the target, the best products and customers, large orders, then two or three recommendations that each point to a figure in the review. End with the company's sign-off steps as a checklist for the user, without performing any of them.

## If something fails

If a tool returns an error, say which figure is missing and carry on with the rest. If a tool says the user isn't allowed to do something, tell them who can; don't retry.
