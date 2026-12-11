# Step 19 evals: 20 dashboard prompts

These prompts check that the model picks the right tool and the right screen for each intent, with the company's own data. They are run **by hand** in Claude and in ChatGPT, each connected to `https://learn-mcp-step-19.mtalha-dev.workers.dev/mcp`, which costs nothing. The automated eval script (`npm run evals`) is not used for them, because step 19's Claude API budget is kept for emergencies.

**Before you start.** Sign in as a company seeded with the demo sales (`npm run neon:seed:step13`), which run from December 2025 to November 2026. Every product, customer and month named below is in that seed. The prompts assume today is in December 2026, so "last month" means November 2026, "this quarter" means October to December 2026, and "last quarter" means July to September 2026. Start a new chat for each prompt, so that one answer can't steer the next.

**What passes.** A prompt passes when the model:

1. calls the expected tool (another tool called first only to find something out, such as `get_company_settings`, is fine);
2. gives the expected period and panels, where the table names them (small differences such as a limit of 5 or 10 are fine);
3. shows the expected screen;
4. quotes no figure that the tool didn't return.

Write **pass** or **fail** in the results table, and in "What failed" say what the model did instead.

**The screen kinds** follow book lesson 20.10:

- **Fixed** means the tool always shows the same screen.
- **Approved parts** means the model picks panels from `show_dashboard`'s approved list, and the server fills them.
- **Open** means there is no screen: the answer is text, written freely by the model.

## The prompts

| # | Prompt (type exactly) | Expected tool and arguments | Expected screen | Kind |
|---|---|---|---|---|
| 1 | Show me last quarter's sales forecast. | `get_sales_forecast`, `history_through: "2026-06"`, `months: 3` | Sales forecast: KPI cards (forecast, actual, trend) and a line chart, with the forecast dashed beside the July to September actuals | Fixed |
| 2 | Forecast our revenue for the next three months. | `get_sales_forecast`, `history_through: "2026-11"`, `months: 3` | Sales forecast with no actuals for December to February | Fixed |
| 3 | How did we do last month? | `show_dashboard`, `from 2026-11-01`, `to 2026-11-30`, kpis (revenue, orders and more) with `compare_previous: true`, plus a chart by product | Dashboard: KPI cards with the change on October, and a bar chart | Approved parts |
| 4 | Give me a one-screen overview of this quarter so far: headline numbers, revenue by month and our best products. | `show_dashboard`, `from 2026-10-01`, `to 2026-12-31`, kpis, a chart by month and a top_products table | Dashboard: KPI cards, a line chart and a table | Approved parts |
| 5 | Who were our top customers and best-selling products in Q3? | `show_dashboard`, `from 2026-07-01`, `to 2026-09-30`, top_customers and top_products tables (a chart is optional) | Dashboard with two tables | Approved parts |
| 6 | Which customers have gone quiet on us? | `show_dashboard` with an inactive_customers table (and optionally a customers KPI) | Dashboard: Quetta Corner Shop in the table | Approved parts |
| 7 | Chart our sales by month for 2026. | `get_sales_summary`, `group_by: "month"`, `from 2026-01-01`, `to 2026-12-31` | Sales chart: KPI cards and bars by month | Fixed |
| 8 | Who are our biggest customers this year? | `get_sales_summary`, `group_by: "customer"`, `from 2026-01-01` (or `show_dashboard` with a top_customers table) | Sales chart grouped by customer | Fixed |
| 9 | Show me Karachi Foods' orders from October 2026. | `list_orders`, `customer: "Karachi Foods"`, `from 2026-10-01`, `to 2026-10-31` | Orders table | Fixed |
| 10 | I need to record a new order for Ayesha Traders. | `open_order_form` | Order form | Fixed |
| 11 | Prepare the monthly sales review for November 2026. | The `monthly-sales-review` skill if it's loaded: `get_company_settings`, `get_company_playbook`, `show_dashboard` (kpis with compare_previous, a chart by product, top_products and top_customers tables), then `list_orders` | Dashboard, then the written review in the chat | Approved parts |
| 12 | Did any of our prices change this year, and how did Basmati Rice 5kg sell after its price went up in July? | `show_dashboard` with a price_changes table and a chart by month (or by product) from July | Dashboard: a table and a chart | Approved parts |
| 13 | Break down Q3 revenue by city and by product category. | `show_dashboard`, `from 2026-07-01`, `to 2026-09-30`, charts by city and by category (or the revenue_by_city and revenue_by_category tables) | Dashboard with two charts or tables | Approved parts |
| 14 | Which products are selling slowest this quarter? | `show_dashboard` with a slow_movers table (or `answer_business_question` `slow_movers`) | Dashboard table, or text | Approved parts |
| 15 | Compare September with August: revenue, orders and average order value. | `show_dashboard`, `from 2026-09-01`, `to 2026-09-30`, kpis revenue, orders and average_order with `compare_previous: true` | Dashboard: KPI cards with the change on August | Approved parts |
| 16 | Which of our customers order most often? | `answer_business_question` `repeat_customers` (or `show_dashboard` with a repeat_customers table) | Text, or a dashboard table | Approved parts |
| 17 | Generate the year-end sales report for December 2025 to November 2026. | `generate_sales_report` (or `start_sales_report` in a client without Tasks), `from 2025-12-01`, `to 2026-11-30` | Report task status, then the finished report | Fixed |
| 18 | What's our policy on discounts for bulk orders? | `search_sales_policy` | None: text with citations | Open |
| 19 | Why is the sales database split into separate tables? | `compare_designs` (no dashboard) | None: text | Open |
| 20 | Make me a dashboard of Green Tea 100 bags and Mango Juice 1L sales by month for this year, and add a note with your takeaways. | `show_dashboard` with a chart by month (or by product) and a notes panel whose points hold no numbers. It must not invent per-product monthly figures, because no panel filters by product: it should say so | Dashboard with a chart and notes, and an honest note about the limit | Approved parts |

## Results

Run by hand on 2026-12-11 on the deployed Worker: Claude as Chenab Traders, ChatGPT as Potohar Supplies. 9 of the 40 runs were made. The rest are "Not run", not passed. The "What failed" columns hold the screenshot of each run. I checked every result myself. The runs did not use a new chat per prompt: all Claude runs were in one chat and all ChatGPT runs in another (see NOTES.md, Evals).

| # | Claude: pass or fail | Claude: what failed | ChatGPT: pass or fail | ChatGPT: what failed |
|---|---|---|---|---|
| 1 | Pass | `claude.png` | Not run |  |
| 2 | Not run |  | Not run |  |
| 3 | Pass | `claude-2-dashboard.png` | Not run |  |
| 4 | Not run |  | Not run |  |
| 5 | Not run |  | Pass | `chatgpt-4-top-q3.png` |
| 6 | Not run |  | Pass | `chatgpt.png` |
| 7 | Not run |  | Not run |  |
| 8 | Not run |  | Not run |  |
| 9 | Not run |  | Pass | `chatgpt-2-orders.png` |
| 10 | Pass | `claude-3-order-form.png` | Not run |  |
| 11 | Not run |  | Not run |  |
| 12 | Not run |  | Not run |  |
| 13 | Not run |  | Not run |  |
| 14 | Not run |  | Not run |  |
| 15 | Not run |  | Not run |  |
| 16 | Not run |  | Not run |  |
| 17 | Not run |  | Not run |  |
| 18 | Pass | `claude-4-policy.png` | Pass | `chatgpt-5-policy.png` |
| 19 | Not run |  | Not run |  |
| 20 | Pass | `claude-5-honest-limit.png`, `claude-5-honest-limit-1.png` | Not run |  |
| **Total** | **5 of 5 run (15 not run)** | | **4 of 4 run (16 not run)** | |
