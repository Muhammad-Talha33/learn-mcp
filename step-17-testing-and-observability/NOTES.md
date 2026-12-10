Live `/mcp` URL: https://learn-mcp-step-17.mtalha-dev.workers.dev/mcp

# Step 17 notes: testing and observability

Deployed as `learn-mcp-step-17` on 2026-12-10 (version dd5cc2d8, then 1322ee07 after the E20 description fix), with D1
`learn-mcp-step-17-auth`, KV `learn-mcp-step-17-cache`, the queues
`learn-mcp-step-17-order-imports`, `learn-mcp-step-17-events` and their `-dlq` queues, the
Workflow `learn-mcp-step-17-generate-sales-report` and the cron `*/15 * * * *`. Smoke checks
after deploy: `/mcp` without a token and with a made-up token answers 401, another web origin
answers 403, and the OAuth discovery documents answer 200.

Where to look in the Cloudflare dashboard for each kind of failure is in
[OBSERVABILITY.md](OBSERVABILITY.md); the server's boundaries are in
[ARCHITECTURE.md](ARCHITECTURE.md).

## Decisions

- **One log line per tool call, from the step 16 audit line.** No second logger: `audit()` in
  `src/audit.ts` now writes `auditFields()` as one JSON line for every call, read or write,
  with `org`, `requestId`, `user`, `role`, `client`, `tool`, `outcome`, `write`, `duration_ms`
  and `error_type`. Only writes are still stored in the `audit_log` table, with the same
  fields as step 16. User, company and client are ids only: no emails, names, arguments,
  tokens or secrets.
- **The error type is the class name, never the message.** A tool helper puts it in the
  result's `_meta` (`stockroom/error_type`: `not_found`, `rejected`, `forbidden`,
  `insufficient_scope`, `refused`), and an unexpected error logs its class
  (`DatabaseUnavailableError`, `NoAccessError` and so on). Every custom error class now sets
  `name`, because the observability test showed they all logged as plain `Error`.
- **Workers Logs and traces on, at 100 percent sampling,** in `wrangler.jsonc`
  (`observability.logs` with invocation logs, and `observability.traces`). This is a
  low-traffic teaching server; OBSERVABILITY.md says when to lower `head_sampling_rate`.
- **Custom spans with `tracing.enterSpan` from `cloudflare:workers`** (checked against the
  current Workers tracing docs): `tool <name>` around every tool call, `db.transaction` and
  `db.connect` in `src/db.ts`, `queue.send` and `queue.consume` for both queues, and
  `workflow.create`, `workflow.status`, `workflow.send_event` and `workflow.terminate`.
  Attributes are ids and counts only. `src/observability.ts` falls back to running the work
  without a span where tracing isn't available (the test runtime).
- **Tool descriptions, not tool changes.** The tool-set review found overlap but no tool to
  merge, rename or remove. Accepted, as description edits only: `get_sales_summary` is the
  default for totals, trends and breakdowns, and `answer_business_question` points there;
  `list_recent_events` (business news), `list_audit_log` (who changed what) and
  `get_import_status` (one import) each say when to use the others; `create_order`,
  `add_to_draft` and `open_order_form` say which fits a one-message order, a step-by-step
  order or a form; `whoami` and `list_my_companies` point at each other;
  `get_company_settings` and `get_company_playbook` say which holds the revenue target and
  which the thresholds; `generate_sales_report` says it is preferred over
  `start_sales_report` in clients that track tasks; after the first eval run (E20), `describe_schema`
  is for what the database holds (tables, columns, keys) and `compare_designs` for why it is
  designed that way (normal forms, anomalies, trade-offs), each pointing to the other. Kept
  separate on purpose: the two report tools (tasks and a no-tasks fallback), `whoami` and
  `list_my_companies`, and `describe_schema`.
- **Architecture rule 4 (who builds KV keys and object names).** The events sweeper listed
  KV keys with the literal prefix `"org:"`. Rather than allow that one file, `src/tenant.ts`
  now exports `TENANT_KEY_PREFIX`, and the sweeper checks each key by rebuilding it with
  `pendingKey()`, so no other file spells the prefix. (A code change, in its own change from
  the rule.)
- **Architecture rule 2, narrowed (decided before the check was finished).** The first
  version said only `src/db.ts` may run any transaction statement. On unchanged code it
  failed on `src/imports.ts`, which uses `SAVEPOINT`, `RELEASE SAVEPOINT` and
  `ROLLBACK TO SAVEPOINT` to keep one bad CSV row from undoing the whole batch. Savepoints
  only work inside a transaction someone else opened, and that code gets its `query` from
  `forTenant()`, so they can't open, end or re-tenant a transaction. The rule is now: only
  `src/db.ts` may run `BEGIN`, `COMMIT`, a plain `ROLLBACK` or `set_config`; savepoints are
  allowed in code that gets its query from `forTenant`. The check still fails on a plain
  `ROLLBACK` anywhere else (shown under Architecture).
- **Evals through the Claude API's MCP connector, read-only.** The automated run uses
  `claude-opus-5-5` with server-side refusal fallbacks, against the deployed
  `learn-mcp-step-17` as staging. The model is offered only the read-only tools (the MCP
  toolset turns every tool off and enables those by name), and the token is
  `stockroom:read` only, so the 6 write prompts are checked by hand in the clients.
  The token comes from `npm run evals:token`: the OAuth code flow with PKCE and a loopback
  redirect, opened in the browser, saved to `.dev.vars` and never printed or pasted.
  The API key is read from `.dev.vars` too. The script counts tokens first, caches the tool
  definitions, and keeps a ledger in `evals/cost-ledger.json` against a hard US$7 budget
  (refuses a full run estimated over $2.50, and any run that could pass $5).

## Testing

`npm run typecheck` passes, and `npm test` runs 33 test files in the Workers runtime
(Vitest with `@cloudflare/vitest-plugin`), one file at a time, against a fresh test
database on the step's Neon branch. The suite includes the step 07 cross-tenant suite, the
step 08 to 16 suites, and 22 new tests: `test/observability` (12, log fields, error types,
nothing secret in a log line) and `test/evals` (10, the eval set matches the real tool list:
every read-only tool is covered, write prompts expect write tools, argument names exist).

Full run on 2026-12-10: 31 of 33 files passed (597 tests passed, 1 failed, 11 skipped) in
about 61 minutes. The two that didn't pass were both Neon connection drops, not code: one
row-level security test in `test/data-matrix.test.ts` got "Connection terminated
unexpectedly" instead of the expected `42501`, and `test/queues/consumer.test.ts` failed to
start with a runtime "internal error". Rerun on their own, both passed (the 5
`sales_reports` matrix tests, and all 11 consumer tests). The suite is slow because every
test opens its own connections to Neon; CI runs the same suite.

Second full run on 2026-12-10, on the code deployed as version 1322ee07: **all 33 files and
all 609 tests passed** in about 62 minutes.

## Evals

`evals/prompts.json` holds 30 prompts from a sales manager and staff: 21 reads covering all 19
read-only tools, a cross-company refusal (an order ref from another company), 2 that need no
tool, and 6 writes. Each has the expected tool, any other acceptable tool, the arguments it
should carry and whether a widget should show. `test/evals` checks the file against the
server's real tool list on every test run.

`npm run evals` has two parts, both against the deployed server as staging, with a read-only
token for user A (Chenab):

- **Part 1, choice-only:** all 30 prompts, with all 33 tool definitions read from the server's
  `tools/list` (write tools included) sent as ordinary tools. The first tool call and its
  arguments are scored, and nothing is ever executed.
- **Part 2, live:** the 24 read prompts through the Claude API's MCP connector, with only the
  19 read-only tools enabled, so the tools really run.

First run, 2026-12-10, `claude-opus-5-5` (results in `evals/results.md`):

| Part | Passed | Cost |
| --- | --- | --- |
| 1, choice-only | 28 of 30 | $0.237 |
| 2, live connector | 23 of 24 | $0.277 |

Estimated beforehand at $1.18 (count_tokens doesn't take `mcp_servers`, so part 2 was counted
with the same read-only definitions as ordinary tools); caching held from the second prompt
of each part. Before and after (rerun of only E19 and E20, $0.158, after redeploying as version 1322ee07):

| Prompt | Before | Change | After |
| --- | --- | --- | --- |
| E19 "Which five customers spent the most this year?" | Part 1 FAIL: `list_orders` first, to find today's date. Part 2 pass. | The eval system prompt now gives today's date, as Claude and ChatGPT do (harness only). | Pass in both parts (`get_sales_summary`). |
| E20 "Why is the sales data split into customers, orders and order lines…?" | FAIL in both parts: `describe_schema`, whose description claimed "why the database is designed this way". | Descriptions split: `describe_schema` is what the database holds (tables, columns, keys), `compare_designs` is why it is designed that way (normal forms, anomalies, trade-offs). The expected answer stays `compare_designs`. | Pass in both parts (`compare_designs`). |

E18 ("What tables are in the sales database and how are they related?") expects
`describe_schema`, so it was rerun after the description change: pass in both parts, $0.134.

**Now: part 1 30 of 30, part 2 24 of 24. Spent $0.805 of the $7 budget** (ledger in
`evals/cost-ledger.json`).

The manual pass in claude.ai and ChatGPT is in `evals/manual-run.md` (prompts and a results
table to fill in); widgets are checked there, since the API run shows none.

## Observability

Every tool call writes one JSON line (`event: "audit"`) with the company, request id, user,
role, client, tool, outcome, whether it writes, `duration_ms` and `error_type`.
`test/observability` (12 tests) checks the fields, the error types (`not_found`,
`forbidden`, `rejected`, the class name of an unexpected error) and that no email, token or
secret ever appears in a log line. Workers Logs and traces are on in `wrangler.jsonc`, and
the custom spans are listed in [OBSERVABILITY.md](OBSERVABILITY.md), which also says where
to look in the dashboard for each kind of failure.

## Architecture

`scripts/check-architecture.sh` checks rules 1 to 10 of [ARCHITECTURE.md](ARCHITECTURE.md)
with `grep` and `awk`, so it runs in Git Bash on Windows and on Ubuntu in CI
(`.github/workflows/step-17-ci.yml` runs it right after checkout, before installing
anything). It fails on a missing folder or file, on a `grep` error, and on a canary search
that finds nothing (so a renamed helper can't make a rule pass silently). Its top comment
lists what it can't catch; rule 11 (no data in Worker memory between requests) is covered by
tests.

On the code as it is now: `check-architecture: all rules hold (rules 1 to 10; rule 11 is
covered by tests).`

The deliberate driver import: `import { Client } from "pg";` added as the first line of
`src/order-tools.ts`. The check printed, and exited 1:

```text
FAIL [1] database driver imported outside src/db.ts: src/order-tools.ts:1:import { Client } from "pg";
check-architecture: 1 problem(s). Fix the code, or change the rule in ARCHITECTURE.md in its own reviewed change.
```

The narrowed rule 2 still catches a plain rollback: `ROLLBACK TO SAVEPOINT ${name}` in
`src/imports.ts` changed to a plain `ROLLBACK`, and the check printed, and exited 1:

```text
FAIL [2] transaction or set_config outside src/db.ts: src/imports.ts:473:      await query(`ROLLBACK`);
check-architecture: 1 problem(s). Fix the code, or change the rule in ARCHITECTURE.md in its own reviewed change.
```

Both edits were undone at once (files compared byte for byte with copies taken before), and
the check passes again.

## Known limits

- **Shared Neon branch.** Step 17 has no Neon branch of its own: it uses step 13's branch
  (`STEP13_OWNER_URL` in `.env`) and step 13's two Hyperdrive configs, as steps 14 to 16 do.
  Neon (10 branches), Hyperdrive (10 configs) and D1 (10 databases) are all full on the free
  plans, and Neon won't delete a branch that has children. Step 17 added no Neon migration,
  so steps 13 to 16 keep working on the same branch. When the bootcamp ends, older steps'
  resources will be retired and re-pointed to shared ones.
- **D1 slot.** To make room for `learn-mcp-step-17-auth`, `learn-mcp-step-09-auth` was
  deleted (step 09 isn't a milestone, and its dedicated Hyperdrive was already retired), so
  the step 09 Worker can no longer sign anyone in.
- **Evals score the first tool call only,** with a system prompt that asks for at most one
  call, to keep each prompt to two model turns. Whether the answer itself is right is checked
  by hand in the clients. Write prompts never run through the connector.
- **Sampling.** Logs and traces are at 100 percent; a busy server would lower that and keep
  every error.
- **Spans aren't available in the test runtime,** so the tests check the fallback and the
  log line, and the spans themselves are checked in the dashboard after deploy.

## Live testing

Manual pass on 2026-12-10 against the deployed server (version 1322ee07), recorded in
`evals/manual-run.md`:

- **Claude, user A (Chenab):** "How did we do this month?" picked `get_sales_summary` ✓. It
  also loaded the monthly-sales-review skill, read the company settings and the playbook,
  and called `list_orders` for large orders, as the skill's template asks.
- **ChatGPT, user B (Potohar):** the same prompt picked `get_sales_summary` ✓. ChatGPT didn't
  display the tool call; asked afterwards, it confirmed `get_sales_summary`.
- **Cross-tenant live check: skipped.** Both companies were seeded with the same data (138
  orders each, SO-1000 to SO-1137), so no order reference exists only in Chenab's company.
  Isolation is covered by the cross-tenant suite, which runs in CI.

Screenshots in this folder: `claude.png`, `chatgpt.png`, `evals.png`, `trace.png` and the
numbered extras; `ci.png` after the push.

## Reflection

- What I learned: passing tests don't prove the model picks the right tool. My eval caught describe_schema and compare_designs claiming the same job (E20), and fixing the descriptions, not the expected answer, made it pass. I also learned to follow one request through a trace to see where its time goes.
- What was hard and how I got past it: the full test suite against Neon took about an hour and sometimes failed because the connection dropped. I learned to tell a flaky connection from a real bug by rerunning only the failed files, and I let CI with its local Postgres be the real check. Keeping the evals inside a $7 budget was hard too; prompt caching, a cost ledger and rerunning only failed prompts kept it under $1.
- What I will learn next on my own: how to run the evals on every push without spending much, for example with a cheaper model or only the prompts whose tools changed.
