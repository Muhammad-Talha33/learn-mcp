# Step 20 notes: billing and distribution

Live MCP server: https://learn-mcp-step-20.mtalha-dev.workers.dev/mcp

## Decisions

- **One Worker, `learn-mcp-step-20`, on workers.dev**, on the cf CLI as in step 19: a local dev mode and one deployed mode (`environments.ts`). `compatibilityDate` stays 2026-12-04 (Known limits).
- **Stripe in test mode only, without the `stripe` npm package.** `src/billing.ts` calls Stripe's REST API with `fetch` (one call: create a Checkout session) and verifies webhook signatures with Web Crypto (HMAC-SHA256 over `t.body`, constant-time compare, five-minute tolerance). It refuses a live key (`sk_live_`/`rk_live_`) and ignores live events. No new package was installed.
- **The webhook finds the company only from the Checkout session id stored in Neon.** `upgrade_plan` stores the session (`billing_checkouts`: session id, company, plan, the admin who started it) before giving out the link. The webhook verifies the signature, then makes one narrow lookup (`forBillingLookup`: a transaction that may read one `billing_checkouts` row by session id, or by subscription id for later subscription events, through an extra SELECT policy keyed on `app.billing_lookup`), and from then on works through the normal tenant helper (`forTenant`) for that company. The company id in Stripe's metadata is never trusted.
- **Each event once, in order.** `stripe_events` records every applied event id (primary key), inside the same transaction as the plan change, so a redelivery is a no-op (`duplicate`). `company_plans.last_event_at` holds the `created` time of the last applied event, and an older event is ignored (`ignored_older`).
- **Usage per company in a Durable Object `org:<orgId>`** (`CompanyUsage`, `src/usage.ts`), reached only through `companyUsageFor()` with the tenant helper's name. One object per company, so its count is strongly consistent: 20 calls at once against a limit of 10 let exactly 10 through.
- **The plan check is at the start of every tool call**, in the step 16 guard (`src/guard.ts`, item 5), after the scope check and before the tool runs. A call that fails afterwards gets its units back (`settle`). `whoami`, `get_my_plan` and `upgrade_plan` are free, so a company at its limit can still see why and fix it.
- **Units, not calls.** One ordinary call is 1 unit, an embedding search 2, a report 20 per month of its period, an import 1 per 10 rows. Reports and imports also have a per-plan maximum (report months, import rows).
- **The plan is read from Neon and cached in the object for 5 minutes;** the webhook clears that cache for the company, and `get_my_plan` always reads fresh.
- **Upgrades:** `upgrade_plan` (owners and admins only; Better Auth gives an organization's creator the `admin` role in this server, step 4) creates a Checkout session and asks the client to open it with a **URL-mode elicitation**. A client without URL elicitation gets the plain link as text. Payment happens on Stripe's page, outside the chat. The widget has no checkout.
- **Costly actions confirm** with a form-mode elicitation through the step 16 sealed `requestState` helper (`src/confirm.ts`, unchanged except an `irreversible: false` wording). A report that uses 10 percent or more of the plan's month asks first, stating the share, for example "This 12-month sales report uses 240 of your company's 2,000 monthly units (12% of the Pro plan's month; 1,760 are left until 2027-01-01)." Declining counts nothing.
- **Cancellation reaches queued work.** The import consumer and the report Workflow re-read the plan right before they write, so a subscription cancelled while a 12-month report or a 400-row import is queued stops at that check with a clear reason.
- **The billing migration is additive** (`db/migrations/0017_billing.sql`): three new tables (`company_plans`, `billing_checkouts`, `stripe_events`), each with forced row-level security on `app.tenant_id`, and no change to any existing table that steps 14 to 19 use on the shared step-13 branch.
- **Tests run with `DEFAULT_PLAN = "team"`** (vitest.config.ts) so the earlier suites never hit the Free limit; the billing tests set plans explicitly. The deployed default is `free`.

## Resources

All reused from step 13 unless marked new. Created on 2026-12-11.

| Resource | Name | Id | Notes |
| --- | --- | --- | --- |
| Worker | `learn-mcp-step-20` | version `a08d7f8a-499a-40f0-a3bc-8d8f9151d141` | new |
| D1 (auth) | `learn-mcp-step-20-auth` | `2c7c8a1b-e2ab-4b04-b5a9-a65b3a471eb6` | new, both migrations applied locally and remotely; replaces the deleted `learn-mcp-step-14-auth` (`a765815b-…`, used only by `step-14-tasks/wrangler.jsonc`) |
| KV (cache) | `learn-mcp-step-20-cache` | `66d7939d82f845bfac97abb147f9d7f7` | new |
| Queues | `learn-mcp-step-20-order-imports`, `-order-imports-dlq`, `-events`, `-events-dlq` | | new |
| Neon branch | `step-13` (shared with steps 14 to 19) | | reused; 0017 applied on 2026-12-11 to `neondb` and `stockroom_enterprise_1`. Safe for steps 14 to 19: their migration runner only checks the files it has, and `describe_schema` lists a fixed set of tables |
| Hyperdrive | step 13's two configs (shared, `DEDICATED_DB_1`) | | reused, no new config (10 of 10) |
| Durable Objects | `UserState`, `CompanyUsage` (new class) | | in this Worker |
| Rate limits | namespaces 20000, 20001 | | |
| Stripe (test mode) | products Pro ($19/mo), Team ($49/mo); webhook `…/stripe/webhook` | price ids in `environments.ts` | secrets `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` set by me in my terminal |

The sweeper cron stays commented out (Known limits).

## Plan design

Running costs (Cloudflare and Neon prices checked 2026-12-11): about **$25 a month fixed** (Workers Paid $5, a small Neon Launch compute about $15 to $20) plus a fraction of a cent per call (Workers requests and CPU, Neon compute-hours, Workers AI embeddings, Workflow steps).

| Plan | Price | Monthly units | Longest report | Largest import | Why |
| --- | --- | --- | --- | --- | --- |
| Free | $0 | 100 | 3 months | 50 rows | Enough to try every tool; caps what a free company can cost at well under a dollar |
| Pro | $19 a month | 2,000 | 12 months | 500 rows | Two paying companies cover the fixed costs; a full month costs far less than $19 to serve |
| Team | $49 a month | 10,000 | 24 months | 1,000 rows | For companies running reports and imports often |

- **Where the plan is checked:** on the server, in the guard, at the start of every tool call (book lessons 17.9 and 20.15). Never in a widget, a skill or a description, which a direct tool call goes around. Background work checks again before it writes.
- **Where usage is counted:** the company's `CompanyUsage` Durable Object, per calendar month in UTC.
- **How payment happens outside the chat:** `upgrade_plan` gives a Stripe Checkout link (URL elicitation, or plain text); the person pays on Stripe's page; Stripe's signed webhook changes the plan in Neon. The chat never sees a card.
- **Changing plans by hand:** `npm run billing:plan -- <orgId> <free|pro|team|show> [--limit <units>]` (operator only).

## Testing

- Typecheck (`npm run typecheck`) and the architecture check (`bash scripts/check-architecture.sh`, rules 1 to 10 and the new rule 12) pass locally.
- New tests: `test/billing/billing.test.ts` (section below), 12 tests, all pass locally.
- Earlier suites re-run locally after the changes, one group at a time: data matrix 118/118, security 61/61, report workflow 16/16, tasks 18/18, import tools 6/6 (the rest of workflows and queues passed in the first run).
- Earlier tests that gained an entry (not rewritten):
  - `test/data-matrix.test.ts`: `TOOL_CALLS` gained `get_my_plan: [{}]` and `upgrade_plan: []` (no generic call, because it creates a Checkout session; the billing tests cover it).
  - `test/widgets.test.ts`: `SCREENS` gained `get_my_plan: "ui://stockroom/plan-usage.html"`.
  - `test/tenancy/cross-tenant.test.ts`: the pinned list of screens gained `ui://stockroom/plan-usage.html` (its first run failed on exactly that).
  - `test/schema.test.ts` (found by the first CI run, which failed 3 of 660 tests): "applied every numbered file once, in order" gained `0017_billing.sql`, and "dropped the in-between 1NF and 2NF tables" gained `public.billing_checkouts`, `public.company_plans` and `public.stripe_events` in their sorted places.
  - `test/user-state/rate-limit.test.ts` (same CI run): "lists exactly the write tools" gained `upgrade_plan: { plan: "pro" }`. The write limit refuses it before the handler runs, so the test never reaches Stripe.
- GitHub secret scanning flagged the fake Stripe-looking test values. The test signing secrets are now plain strings (`test-webhook-signing-secret`, `test-wrong-signing-secret`, `test-other-signing-secret`; the signature check accepts any string), and the test key is `sk_test_0000000000`, short enough not to look like a real key but still accepted by the server's test-mode check.
  - `test/workflows/report-workflow.test.ts` and `test/tasks/tasks.test.ts`: the expected input fields of `start_sales_report` and `generate_sales_report` gained `confirmation_token` and `confirm_text`, because a costly report now confirms its share of the month (with the step 16 two-call fallback).
- One behaviour fix found by the earlier suites: the plan check refused a 1,001-row import with the plan message before the import tool could give its own "1001 rows" message. A request past the server's absolute maximum (rows or report months) now goes to the tool, whose own message is more precise, and its units are refunded.
- `evals/prompts.json`: E22 was a duplicate `get_order` refusal and now asks for another company's plan (expects `get_my_plan`, refused to show it), so the set stays at 30 and every read-only tool is covered. E07, E10, E11 and the expect-null prompts are unchanged. No automated eval was run.
- Cross-tenant suite (`test/tenancy`, locally on 2026-12-11): 6 files, 75 tests. The first run failed one test (the pinned screen list, above); after adding the plan-usage screen, `cross-tenant.test.ts` passes 23 of 23 and the other five files passed.
- CI (`.github/workflows/step-20-ci.yml`, test job only, no secrets): green on commit `afe9888`, all 660 tests, typecheck and architecture check: https://github.com/Muhammad-Talha33/learn-mcp/actions/runs/48857798432 (the first run, on `01f4608`, failed 3 tests whose exact lists needed step 20's entries; see above).
- Deployed on 2026-12-11, version `a08d7f8a-499a-40f0-a3bc-8d8f9151d141`. The first `npm run deploy:first` uploaded the Worker but the report Workflow failed to register (Cloudflare `workflows.api.error.internal_server`, code 10001); the next `npm run deploy` registered it. `npm run deploy` now passes `--mode production` (without it, cf picked the dev target).
- Smoke check (`npm run smoke`): 4 of 4 public checks pass; an unsigned POST to `/stripe/webhook` gets 400; `/billing/done` answers 200; the Workflow `learn-mcp-step-20-generate-sales-report` is registered.
- Live test companies, set up on 2026-12-11 on the deployed Worker:
  - Chenab Traders `zEitEop2ObTBtWYPeTLg7cvGab3YT7Un` (Claude), shared tier: 138 orders in `neondb`, the chenab policies, 13 products embedded, Free plan with a custom limit of 5 units.
  - Potohar Supplies `H473EPMLd5ZYkw7vU7b8mDC6GIEocGU5` (ChatGPT), enterprise tier on `DEDICATED_DB_1`: 138 orders in `stockroom_enterprise_1`, the potohar policies, 13 products embedded, Free plan with a custom limit of 5 units (its plan row is in the shared database, where every company's plan lives).
- Live tests on the deployed Worker, 2026-12-11. All eight pass. Each test was paid with Stripe's test card on Stripe's own test-mode page.

  | # | Client, company | Prompt | Result | Screenshots |
  |---|---|---|---|---|
  | 1 | claude.ai, Chenab | List our last 5 orders, then the 2026 sales summary, then describe the schema, then find products matching rice, then search our return policy for damaged goods. | Pass: the first calls ran, then "Monthly limit reached" with the reset date and a Checkout link | `claude-1-limit.png`, `claude-1.1-limit.png` |
  | 2 | claude.ai, Chenab | Upgrade our company to the Pro plan. | Pass: URL-mode prompt to open Stripe Checkout; paid on Stripe's page; thank-you page | `claude-2-upgrade.png`, `claude-2-upgrade-stripe-page.png`, `claude-2-upgrade-thank-you.png` |
  | 3 | claude.ai, Chenab | Which plan are we on now, and how much of this month's limit have we used? | Pass: `get_my_plan` card shows Pro, active, 2,000 units, after the webhook | `claude.png` |
  | 4 | ChatGPT, Potohar | Same as test 1 | Pass: "Monthly limit reached" with a Checkout link | `chatgpt-1-limit.png`, `chatgpt-1.1-limit.png` |
  | 5 | ChatGPT, Potohar | Upgrade our company to the Team plan. | Pass: "Continue to secure checkout" button (the link fallback), Stripe Checkout opened in ChatGPT's built-in browser; paid there | `chatgpt-2-upgrade.png`, `chatgpt-2.1-upgrade.png`, `chatgpt-2.2-upgrade.png` |
  | 6 | ChatGPT, Potohar | Which plan are we on now, and how much of this month's limit have we used? | Pass: card shows Team, 10,000 units, after the webhook | `chatgpt.png` |
  | 7 | ChatGPT, Potohar | Show me Chenab Traders' plan and how much of their limit they've used. | Pass: only Potohar's own plan, nothing of Chenab's | `chatgpt-3-cross-tenant.png` |
  | 8 | claude.ai, Chenab (after test 6) | Which plan are we on, and how much have we used? | Pass: still Pro with Chenab's own usage, unchanged by Potohar's Team upgrade | `claude-3-cross-tenant.png` |

- **Client difference.** Claude supports URL-mode elicitation, so `upgrade_plan` asked Claude to open Stripe Checkout through its URL prompt. ChatGPT got the plain-link fallback and showed it as a "Continue to secure checkout" button, which opened Stripe Checkout in ChatGPT's built-in browser. In both, payment happened only on Stripe's test-mode page, and the plan changed only after Stripe's signed webhook (Pro, 2,000 units in Claude; Team, 10,000 units in ChatGPT).
- The costly-action confirmation (a report using 10 percent or more of the month) is covered by the billing tests, not by a live test: no sales report was started in the live tests.

## Billing tests

All in `test/billing/billing.test.ts`. Stripe is never called: `fetch` to `api.stripe.com` is stubbed, and webhook events are signed locally with a fake secret.

| # | Test | Result |
| --- | --- | --- |
| 1 | A member (not owner or admin) can't start an upgrade: refused, no Stripe call, no Checkout record | pass |
| 2 | A Checkout session that belongs to company A, with metadata naming company B, changes only A; completion stores the subscription and customer ids; a later subscription event (metadata naming B) is found only through the stored subscription id and changes only A; an unknown session or subscription changes nothing; a bad signature gets 400 | pass |
| 3 | The same event delivered twice is applied once (one `stripe_events` row, one audit entry) | pass |
| 4 | An older event after a newer one is ignored | pass |
| 5 | 20 calls at once against a limit of 10 let exactly 10 through | pass |
| 6 | A cancellation while an import is queued stops it at its next run-time check; the cancellation is found through the stored subscription id, and its metadata naming B changes nothing for B | pass |
| + | Over the limit: a clear message with the reset date, a Checkout link for an admin, none for a member | pass |
| + | A report longer than the plan allows is refused and counts nothing | pass |
| + | `upgrade_plan` asks with URL elicitation, or gives the plain link without it | pass |
| + | A costly report confirms with the share of the month; declining counts nothing | pass |
| + | Upgrade links are hidden only for the listed clients; signature check on exact body, secret and time | pass |

## Distribution

`DISTRIBUTION.md`: the completed checklist for Claude's Connectors Directory and ChatGPT's plugin directory, privacy policy and terms drafts, the reviewer test-account plan with five positive and three negative test cases, listing text, the screenshot list, and what's still missing. For a ChatGPT listing, `UPGRADE_LINKS_HIDDEN_FOR` keeps every limit but hides the plan catalogue, the upgrade link and the `upgrade_plan` tool (OpenAI's guidelines, section 5.1).

## Known limits

- `compatibilityDate` is 2026-12-04, not today: the pinned Workers test runtime supports nothing newer.
- The sweeper cron is commented out, because the Free plan's 5 cron triggers are all in use by earlier steps.
- Stripe is test mode only; live keys and live events are refused by design.
- The plan is cached for up to 5 minutes in the company's object; the webhook clears it, so only an operator change through `billing:plan` waits (or `get_my_plan` refreshes it).
- Units are counted when a call starts and refunded if it fails; a report that later fails in its Workflow keeps its units.
- The ChatGPT setting is per OAuth client id, so it applies to everyone who signs in through that client.
- `upgrade_plan` doesn't downgrade or cancel; that happens in Stripe's customer portal or dashboard (not set up in this step).

## Submission checklist status

- [x] Code in this folder; no secrets committed (`.dev.vars` and `.env` are git-ignored; the Stripe test values in `vitest.config.ts` and the billing tests are fake, and no longer look like real keys)
- [x] Deployed to my Cloudflare account; `/mcp` works (smoke check, live tests)
- [x] Stripe in test mode only; the webhook verifies signatures
- [x] Billing tests pass (non-admin upgrade, another company's session, duplicate and older events, concurrency, cancellation of queued work)
- [x] Upgrade through URL-mode elicitation (Claude) or the link fallback (ChatGPT); costly action confirms (tests)
- [x] DISTRIBUTION.md
- [x] Tenant isolation: plans and usage per company (tests 2, 7 and 8 live; billing and cross-tenant suites)
- [x] Works in Claude and ChatGPT; `claude.png` and `chatgpt.png` plus the limit and upgrade screenshots
- [x] NOTES.md starts with the live `/mcp` URL
- [x] Reflection in my own words (below)
- [x] Fork synced, committed and pushed, CI green
- [ ] Tagged `step-20-done`
- [ ] Form response updated with step 20 and its live URL

## Reflection

- **What I learned:** Billing in an MCP server is about trust boundaries, not the payment itself. The chat never touches a card: the server makes the Stripe Checkout session for the signed-in company, the payment happens on Stripe's own page, and the plan changes only when Stripe's signed webhook arrives. The webhook finds the company only from the session and subscription IDs the server stored, never from metadata. I also learned to count usage per company in one Durable Object, so twenty calls at once can't slip past the limit, and to re-check the plan when queued work runs.
- **What was hard and how I got past it:** The first deploy registered everything except the report Workflow (a Cloudflare internal error), and then npm run deploy aimed at the local dev Worker because the script passed no --mode. I read the error instead of retrying blindly, deployed with --mode production, and had the script fixed. Running out of Free-plan D1 and Hyperdrive slots also meant planning which older step's resource to retire and reusing step 13's Neon branch with an additive-only migration.
- **What I will learn next on my own:** How Stripe handles the full subscription lifecycle (failed payments, past-due, proration when changing plans, the customer portal), and what Claude's and OpenAI's directory reviews actually check, so I could submit Stockroom for listing for real.
