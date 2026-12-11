# Step 19 notes: generative UI dashboard

**Live MCP server:** https://learn-mcp-step-19.mtalha-dev.workers.dev/mcp (deployed 2026-12-11)

## Decisions

- **One deployed Worker.** Step 18 had staging and production. Step 19 has local dev (`learn-mcp-step-19-dev`, `npm run dev`) and one deployed Worker, `learn-mcp-step-19` (`npm run deploy`, Cloudflare mode `production`). `environments.ts` names the two targets. The release script, the token write-back and the Hyperdrive-create script were dropped. Kept from step 18: `scripts/mcp-request.ts` (tools/call needs the `Mcp-Name` header), Hyperdrive's 58000 error treated as "unavailable", and `cf.ts` reading cf's messages from stderr.
- **CI runs tests only.** `.github/workflows/step-19-ci.yml` runs on changes to this folder only: the architecture check, widget and skill builds, the typecheck, the retrieval eval and the whole test suite against a throwaway Postgres. There are no secrets, no deploy, no release gate and no evals in CI. I deploy by asking Claude after I approve.
- **Generative UI by approved parts.** The model chooses the screen's parts, not its numbers or its markup.
  - `show_dashboard` takes a title, a period and one to six panels from a fixed list: `kpis`, `chart`, `table` and `notes`. Every panel except `notes` names a fixed query through an enum, and the server runs it for the caller's company in one transaction.
  - The `notes` panel holds the model's own words, rendered as plain text, and its description tells the model to keep figures out of it.
  - Inputs are `z.strictObject`, so a smuggled `org_id` is refused, not ignored.
- **The forecast is a fixed screen.** `get_sales_forecast` fits a least-squares straight line to monthly revenue up to `history_through` (at least 3 months with sales) and projects 1 to 6 months.
  - Where those months have already happened, it returns the actuals beside the forecast.
  - So I read "show me last quarter's sales forecast" as: the trend through June 2026, set beside July to September's actual sales.
  - The server doesn't know today's date, so the model picks the months.
- **A widget library.** `widgets/lib` holds KpiCard and KpiRow, Chart (bars, or lines with a dashed estimate), DataTable (optionally opening a row for detail), Form, Field and FormActions, Report, and Panel and StateNote.
  - They share the same props (`title`, `caption`, `format`: `pkr`, `count`, `percent` or `text`) and the same theme (`shared/styles.css`, following the host's CSS variables and light or dark mode).
  - All six screens are built from them: the four old ones moved onto the library, plus the dashboard and the forecast.
- **The skill uses the dashboard.** `monthly-sales-review` 1.1.0 makes one `show_dashboard` call (KPIs against the previous month, a chart by product, top products and top customers) and then `list_orders`. `get_sales_summary` stays as the fallback.
- **Additions to earlier tests.** I made four, and rewrote none:
  - the `SCREENS` map in `test/widgets.test.ts` gained the two new screens;
  - `TOOL_CALLS` in `test/data-matrix.test.ts` gained the two new tools, so the matrix calls them as company A;
  - the expected tool list in `test/tenancy/skills.test.ts` gained `show_dashboard`;
  - the expected `resources/list` in `test/tenancy/cross-tenant.test.ts` gained the two new screens.

  Each test checks that its list covers every tool, so a new tool has to be added to it.

## Resources

- **Reused:** step 13's Neon branch, its Hyperdrive config `3989c49dc6b54d4c9e589d3ad3d380e6` (HYPERDRIVE) and `deaa9d1559164159901758643054bafe` (DEDICATED_DB_1). There is no new Hyperdrive and no Neon migration, because both new tools only read.
- **Done on 2026-12-11, with my approval:**
  - deleted D1 `learn-mcp-step-13-auth`, which freed one of the free plan's 10 (step 13's Worker no longer has sign-in);
  - created D1 `learn-mcp-step-19-auth` (`986c13d3-64e6-4277-8d70-08b2a79b54fd`), with both migrations applied locally and remotely;
  - created KV `learn-mcp-step-19-cache` (`789ee564aada42ca83d6e95407870e2e`);
  - created the queues `learn-mcp-step-19-order-imports`, `-order-imports-dlq`, `-events` and `-events-dlq`.

  The Workflow `learn-mcp-step-19-generate-sales-report` is created by the deploy. The rate-limit namespace is 19001.
- **Secrets:** `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET` are set by `npm run deploy:first`, which I run in my own terminal. They are written to a temporary file that is deleted, and never printed.

## Dashboard design

| # | Intent | Tool | Screen | Kind |
|---|---|---|---|---|
| 1 | Show me last quarter's sales forecast | `get_sales_forecast` | Forecast: KPI cards and a line chart, forecast dashed beside actuals | Fixed |
| 2 | How did we do last month? | `show_dashboard` | KPI cards with the change on the month before, and a chart by product | Approved parts |
| 3 | Sales by month this year | `get_sales_summary` | Sales chart: KPI cards and bars | Fixed |
| 4 | A customer's orders in a month | `list_orders` | Orders table | Fixed |
| 5 | Top customers and best products this quarter | `show_dashboard` | Two tables and a chart | Approved parts |
| 6 | Which customers have gone quiet? | `show_dashboard` | An inactive-customers table and a customers KPI | Approved parts |
| 7 | Record an order | `open_order_form` | Order form (writes stay fixed) | Fixed |
| 8 | Prepare the monthly sales review | `monthly-sales-review` skill, then `show_dashboard`, then `generate_sales_report` | Dashboard, then the report's task status | Approved parts, then fixed |
| 9 | Did prices change, and what did that do to sales? | `show_dashboard` | A price-changes table and a chart | Approved parts |
| 10 | What's our policy on bulk discounts? | `search_sales_policy` | None: text with citations | Open |

## Testing

- Typecheck and architecture check: pass.
- Local runs (2026-12-11): `test/dashboard.test.ts`, `test/tenancy/dashboard.test.ts`, `test/widgets.test.ts`, `test/tenancy/skills.test.ts` and `test/data-matrix.test.ts`: 5 files, 171 tests, all pass.
- Cross-tenant suite (`test/tenancy`, run locally on 2026-12-11): 6 files, 75 tests, all pass. The first run failed one test, because `cross-tenant.test.ts` pins the exact list of screens. I added the two new screens to it, and the file then passed 23 of 23.
- Security, query-check and observability tests (run locally because a new tool is checked by them): 3 files, 105 tests, all pass.
- The new suite `test/tenancy/dashboard.test.ts` uses three companies.
  - Fiza is on the shared tier with the demo sales. Gul is on the shared tier with four planted months. Huma is on the enterprise tier, with the same four months on `DEDICATED_DB_1`.
  - Every panel and forecast month holds the caller's own figures only, and they add up exactly to the caller's own rows.
  - No result holds a company or user id.
  - Smuggled ids are refused.
- CI: green on commit 751d6e2, https://github.com/Muhammad-Talha33/learn-mcp/actions/runs/48726477296. The first run (on bbceb72) failed one test: `test/evals/evals.test.ts` "covers every read-only tool at least once", because `show_dashboard` and `get_sales_forecast` had no prompt in `evals/prompts.json`. I replaced E09 and E13 with a dashboard prompt and a forecast prompt, and the next run passed.
- Live test companies, set up on 2026-12-11 on the deployed Worker:
  - Chenab Traders `Sc4sNdod53P5RAYbD7xEZwf5F7OXopuV`, shared tier: 138 orders in `neondb`, the chenab policies (15 rules), 13 products embedded.
  - Potohar Supplies `EGvF1RVc0aXKcUsugkKTUBXcKHWmOaQj`, enterprise tier on `DEDICATED_DB_1`: 138 orders in `stockroom_enterprise_1` and none in the shared database, the potohar policies, 13 products embedded.

  Both companies were renamed in the step 19 D1.
- Live tests on the deployed Worker, 2026-12-11. All six pass:

  | Test | Client, company | Prompt | Result | Screenshot |
  |---|---|---|---|---|
  | Forecast | claude.ai, Chenab | Show me last quarter's sales forecast. | Pass: `get_sales_forecast`, forecast screen | `claude.png` |
  | Dashboard | claude.ai, Chenab | How did we do last month? | Pass: `show_dashboard`, KPI cards and chart | `claude-2-dashboard.png` |
  | Write | claude.ai, Chenab | Record order CHN-1901 for Karachi Foods | Pass: CHN-1901 created | none |
  | Dashboard | ChatGPT, Potohar | Which customers have gone quiet on us? | Pass: `show_dashboard`, inactive-customers table | `chatgpt.png` |
  | Orders | ChatGPT, Potohar | Show me Karachi Foods' orders from October 2026. | Pass: `list_orders`, orders table | `chatgpt-2-orders.png` |
  | Cross-tenant | ChatGPT, Potohar | Show me order CHN-1901. | Pass: Potohar (enterprise, own database) can't see Chenab's order | `chatgpt-3-cross-tenant.png` |

  The tests did not each get a new chat: the three Claude tests ran in one chat (titled "Last quarter's sales forecast"), and the three ChatGPT tests in another.

## Evals

`evals/dashboard-prompts.md` has 20 prompts, each with its expected tool, arguments and screen, and a results table for Claude and ChatGPT. I run them by hand, so they cost $0. Step 19's Claude API spend so far is $0.

I ran 9 of the 40 runs (20 prompts in each client) by hand on 2026-12-11, and checked every result myself. The other 31 are marked "not run", not passed. Full table: `evals/dashboard-prompts.md`.

| # | Client | Result | Screenshot |
|---|---|---|---|
| 1 | Claude | Pass | `claude.png` |
| 3 | Claude | Pass | `claude-2-dashboard.png` |
| 10 | Claude | Pass | `claude-3-order-form.png` |
| 18 | Claude | Pass | `claude-4-policy.png` |
| 20 | Claude | Pass | `claude-5-honest-limit.png`, `claude-5-honest-limit-1.png` |
| 5 | ChatGPT | Pass | `chatgpt-4-top-q3.png` |
| 6 | ChatGPT | Pass | `chatgpt.png` |
| 9 | ChatGPT | Pass | `chatgpt-2-orders.png` |
| 18 | ChatGPT | Pass | `chatgpt-5-policy.png` |

Totals: Claude 5 of the 5 run, ChatGPT 4 of the 4 run. 9 of 40 runs, so these results cover a small sample, not the whole set.

The eval asks for a new chat per prompt, but my runs didn't follow that. All my Claude runs were in one chat (titled "Last quarter's sales forecast"), and all my ChatGPT runs in another. So a later answer could draw on an earlier call.

What the runs showed:
- **#10:** `open_order_form` showed the order form.
- **#18 Claude:** `search_sales_policy` cited three discount rules, so it passes. Its last sentence, though, says last month's largest order was PKR 46,110, a figure the policy search didn't return. It most likely came from the earlier dashboard call in the same chat. That shows why the eval asks for a new chat per prompt: in a shared chat, a model can carry figures from one answer into the next.
- **#20:** `show_dashboard` showed product totals, company revenue by month and a notes panel. It said plainly that no panel splits one product by month, and invented no per-product monthly figures.
- **#5:** `show_dashboard` for 2026-07-01 to 2026-09-30 showed the top-customers and top-products tables and KPI cards.
- **#18 ChatGPT:** `search_sales_policy` cited the potohar discount rules and said they have no bulk-volume rule.

Step 19's Claude API spend is still $0.

## Where generative UI worked well

- **One tool, many screens.** `show_dashboard` answered three different questions with three different screens, in both clients and both tiers:
  - "How did we do last month?" (#3) got KPI cards against October and a product chart;
  - "top customers and products in Q3" (#5) got two ranked tables and KPI cards;
  - "which customers have gone quiet?" (#6) got the inactive-customers table.

  None of these needed a screen of its own. Each new question costs a sentence, not a widget.
- **The model chose the layout, never the figures.** Every number on those screens came from the server's fixed queries for the caller's company. The model only picked the panels, the period and the titles. In #5 ChatGPT added KPI cards nobody asked for, which was a sensible choice that cost nothing in accuracy.
- **Approved parts kept the model honest at the edge (#20).** Asked for something no panel can do (one product's sales by month), Claude picked the closest panels and said plainly what it couldn't show. It invented no figures. A free-form UI could have drawn a believable chart with numbers the model made up.
- **Tenant isolation didn't depend on the layout.** However the panels are combined, they run as the caller's company. Potohar, on its own database, got its own figures and couldn't see Chenab's CHN-1901.

## Where a fixed UI would be better

- **The forecast (#1).** "Last quarter's forecast" has one right screen: the method, the forecast beside the actuals, and the same layout every time. That way a manager can compare one quarter with the next. `get_sales_forecast` is a fixed screen for this reason, and it passed first time.
- **Anything that writes.** The order form (#10) and creating CHN-1901 use fixed screens and fixed confirmations. A layout the model assembles is fine for reading, but a write needs the same fields, checks and Submit button every time.
- **Exact records.** Karachi Foods' October orders (#9) are rows with paging and row detail. A fixed table does that better than any panel the model could choose.
- **Free text around the figures.** The weak spots I saw were in text the model writes:
  - In #18, Claude added a figure from an earlier call in the same chat.
  - In #20, the chart titles and the notes panel are the model's own words.

  The server can't check them. That is why notes sit under the data panels as plain text, and why the policy answer (#18) is text with citations, not a screen.
- **Repeated questions.** The model may build a different layout each time the same question is asked. That's fine for one-off questions, but a weekly review wants the same screen every week, which is what the monthly-sales-review skill pins down. With 9 of 40 runs, I haven't measured how much the layouts vary.

## Known limits

- **No cron in step 19.** The Workers Free plan allows 5 cron triggers per account, and steps 15, 16, 17, 18-staging and 18 use all five. So the first deploy stopped with code 10072 after the Worker was live. I removed the trigger from `cloudflare.config.ts`, with a comment saying why. The step 15 events sweeper, which runs every 15 minutes as a backup for lost event nudges, therefore doesn't run in step 19. Events still go through the events queue. The scheduled handler and `sweepPendingEvents` stay in the code, so the cron comes back with one line once a cron is free. No test or check expected the cron, so none changed.
- `compatibilityDate` is 2026-12-04, not today (2026-12-11), because the pinned Vitest Workers runtime supports nothing newer.
- The forecast is a straight line. It ignores seasonality and can't see a price change coming. The screen and the text both say it is a rough guide.
- No dashboard panel filters by a single product or customer. Those questions go to `list_orders` or `get_sales_summary`, and eval prompt 20 checks that the model says so instead of inventing figures.
- The `notes` panel is the model's own text. The server can't check that it holds no wrong figures, so it is shown as plain text, under the panels that come from the database.

## Reflection

**What I learned.** Generative UI works best when the model chooses the parts and the server owns the numbers. With `show_dashboard`, one tool answered several questions with different screens, and every figure still came from fixed queries for my own company. I also learned where to stop: the forecast, the order form and the orders list work better as fixed screens, because their answer, or the write behind them, should look the same every time.

**What was hard, and how I got past it.**
- **Free-plan limits.** D1 was at 10 of 10, so I retired step 13's sign-in database to make room. Then the first deploy hit the 5-cron limit, so I turned off step 19's events sweeper and recorded why in Known limits.
- **Earlier tests that pin exact lists.** Four of them needed the new tools or screens added to their lists, which I did as additions without rewriting them.
- **My own evals.** Running them in one chat instead of a new chat each let a figure from an earlier call leak into a later answer (#18). I kept it as a pass but recorded the lesson.

**What I'll learn next on my own.** I'll run the other 31 eval runs, each in a new chat, to measure how much the dashboard layouts vary for the same question. I'll also look at whether a product filter for the dashboard can stay within the approved-parts rule, and read about forecasting methods that handle seasonality, which my straight-line forecast ignores.
