Live `/mcp` URL: https://learn-mcp-step-13.mtalha-dev.workers.dev/mcp

# Step 13 notes: year-end sales reports with Cloudflare Workflows

Deployed 2026-12-09 as `learn-mcp-step-13` (version 5cc9937e), with the Workflow
`learn-mcp-step-13-generate-sales-report`, the step 13 queues and both queue consumers
attached. Smoke checks: `/mcp` without a token answers 401, and both OAuth discovery
documents answer 200.

## What I built

- **The `generate_sales_report` Workflow** (`GenerateSalesReport` in
  `src/report-workflow.ts`). It runs in the same Worker as `/mcp`, bound as `SALES_REPORTS`.
  Its only params are the tenant envelope `{ orgId, userId, requestId }` and the year, and it
  checks them with a strict schema. Its named steps:
  1. `read orders page 1`, `read orders page 2`, and so on: 1,000 order lines a page, read
     in keyset order (order id, then product id), at most 50 pages.
  2. `compute totals`: revenue, orders and units by month (all 12), and the top 10
     products and customers. A pure function.
  3. `save report`: re-checks that the starter is still a member, then saves the totals to
     `sales_reports` and moves the report to `awaiting_approval`.
  4. `wait for approval`: `step.waitForEvent("approval")` with a 7-day timeout. A timeout
     runs `expire report`.
  5. `publish`: re-checks in D1, right then, that the approver is still an **admin** of the
     run's company and that the starter is still a **member**, then publishes the report.
     If either has lost the right, it ends the report as `refused` with the reason.
  - If a step fails every retry, `record failure` marks the report `failed` at that step.
- **`start_sales_report`** (any member, optional `year`, the current year by default). It
  records the report in Neon first, then creates the Workflow instance with the same id
  (`RPT-` plus 8 characters). It returns the id at once.
- **`get_report_status`** (read-only). It shows the status, the current step, any error,
  what to do next, and, once the report is saved, a short summary: revenue, orders, units,
  best month, and the top 3 products and customers. Without an id it lists the company's 5
  latest reports. If the instance itself errored or was terminated, it shows the report as
  failed.
- **`approve_report`** (admins only). It finds the report in the caller's own company,
  checks it is `awaiting_approval`, and only then sends the `approval` event. The event
  carries only the approver's id, never a company.
- **Migration `0013_sales_reports.sql`.** One row per run, with the primary key
  `(org_id, report_id)`. Row-level security is forced, with `USING` and `WITH CHECK`.
  `CHECK`s keep the status and its fields consistent: a published report has totals and an
  approver. `stockroom_app` has no `DELETE` or `TRUNCATE`.

## Decisions

- **The row first, then the instance.** The report belongs to a company before the
  Workflow exists, so status and approval look it up by `(caller's company, id)` in Neon,
  under row-level security. They only touch the Workflow binding after that lookup has
  found it. Another company's run gets exactly the same "No report … in this company" text
  as an id that doesn't exist.
- **Why each step is safe to retry:**
  - Pages are read from a fixed cursor in a fixed order, so a retry returns the same lines.
  - The totals are a pure function of the saved pages, with ties broken by name.
  - Save and publish are `UPDATE`s of the run's one row that only move it forward
    (`running` → `awaiting_approval` → `published`). A second save or publish changes
    nothing, and `saved_at` uses `coalesce`.
  - Code outside the steps only decides what to do next, from the params and step results.
- **Rights are checked at the moment of each write, not when the run starts.** The
  approver's role is read when the event is handled, so a demotion between approval and
  publish stops the report. The company always comes from the run's params, so an approval
  naming another company's admin is refused. A refused, expired or failed report is never
  restarted: the user starts a new one.
- **A 7-day approval timeout.** It gives a week for an admin to approve. A waiting
  instance uses no CPU and doesn't count against the 100 concurrent instances on the Free
  plan. The Free plan keeps run history for 3 days, but the report row in Neon is the
  lasting record.
- **The database steps' retry settings.** 3 more tries, 5, 10 and 20 seconds apart, with a
  1-minute timeout per try.
- **Report size limits.** 1,000 lines a page and at most 50 pages (50,000 lines a year).
  This keeps each step result well under 1 MiB and each run well under the step limits. A
  larger year ends as `failed` with a clear reason.
- **Approving is limited to admins, starting is not.** Any member can ask for a report,
  but only an admin can publish it. Both tools count against the step 11 limit of 20 writes
  a minute.
- **One Neon branch, `step-13`.** Neon was at 9 of 10 branches, so `STEP13_OWNER_URL`,
  `DEV_OWNER_URL` and `TEST_DATABASE_URL` all point at it. The tests create and drop their
  own throwaway databases on it. They reuse the live `stockroom_app` password that
  `npm run neon:connector:step13` saves, so a test run doesn't break the deployed Worker's
  Hyperdrive. `neon:connector:dev` was removed for the same reason.
- **`compatibility_date` stays `2026-12-04`.** The pinned wrangler 4.169.1 and its runtime
  don't support a later date.

## Testing

`npm run typecheck` passes. The full `npm test` run on the `step-13` branch passed 424 of
426 tests, across 25 files. That run includes the step 07 cross-tenant suite, step 08 search
isolation, step 09 widgets, step 10 skills, step 11 Durable Objects and the step 12 queue
tests. The two failures were fixed and re-run on their own, and both now pass:

- The rate-limit test's list of write tools was missing the two new tools.
- The step 12 end-to-end import test ran out of time on a slow link to Neon (about 200 ms a
  round trip). Its timeout went from 3 to 6 minutes.

A final full run after both fixes (and after a network drop) passed 24 of 25 files, 407
tests, with 19 skipped. In that run the step 10 skills suite timed out while setting up,
waiting on Neon, and it passed all 19 tests when run on its own straight after. All 426
tests have now passed. A full run takes about 40 minutes on this connection, because
every test talks to Neon.

New tests in `test/workflows/`:

- **`report-workflow.test.ts`** runs real local Workflow instances started through `/mcp`
  with real tokens:
  - **Start to published:** the report answers at once, saves totals equal to the year's
    revenue in SQL, and waits. A member can't approve it. An admin approves it, it is
    published with `approved_by`, and approving again says "already published".
  - "isn't ready to approve" while it is still running.
  - The enterprise company's report is written only to `DEDICATED_DB_1`.
  - **Expired:** `forceEventTimeout` makes the wait run out, and the report is marked
    expired.
  - **Approver demoted between approval and publish:** the first try of the publish step
    is held. The approval is accepted, the approver is demoted in that gap, and the report
    ends `refused` with "their role is now member". It is not published.
  - **Approver removed after approving:** the report is refused.
  - **Starter removed while waiting:** the admin's approval is refused.
  - **Starter not a member before the save:** the run is refused at `save report`, and no
    totals are saved.
  - **Another company:** Potohar gets the same text for Chenab's id as for an unknown id,
    in both status and approve, and Chenab's run still waits. An approval naming Potohar's
    admin, sent straight to Chenab's run, is refused.
  - **Retries:** with failures injected (`mockStepError`) on a page read, the save and the
    publish, the run keeps exactly one report with the right totals. Saving and publishing
    twice changes nothing. A step that fails every try ends the report `failed` at that
    step.
- **`totals.test.ts`** covers the pure parts: the totals, a fixed order whatever order the
  lines come in, the top 10, the strict params, the ids, the refusal wording and the status
  view.
- **Updated:** the data matrix, the query check (the Workflow's queries run with the
  policies lifted), the schema test, the rate-limit test and `plantCompany`. These now cover
  `sales_reports` and the three new tools.

**CI:** `.github/workflows/step-13-ci.yml` runs the builds, the typecheck, the retrieval
eval, the Workflow and queue tests, the data matrix and the query check. It runs against a
pgvector Postgres container as a non-superuser owner, with no secrets.

## Live testing

Tested on the deployed server, 2026-12-09.

- **Claude, user A, Chenab (shared tier):** report `RPT-M69NV2TP` started and went through
  read orders, compute totals and save report, then waited for approval. I approved it, and
  it was published with a summary. Screenshots: `claude-start.png`, `claude-waiting.png`,
  `claude-approve.png`, `claude.png`.
- **ChatGPT, user B, Potohar (enterprise tier on `DEDICATED_DB_1`):** report `RPT-NAQVFDR8`
  went through the same steps and was published. Screenshots: `chatgpt-start.png`,
  `chatgpt-waiting.png`, `chatgpt-approve.png`, `chatgpt.png`.
- **Isolation:** as B in ChatGPT, I asked to show and approve A's report `RPT-M69NV2TP`. It
  answered "not found", the same as for an id that doesn't exist, and nothing was approved
  (`chatgpt-cross-tenant.png`).
- The automated tests prove that a demoted approver and a removed starter are refused
  before publishing. I didn't test those live.

## Security

- The company and user come only from the verified token on the tool call. In the
  Workflow, they come only from the params the server wrote. No tool takes a company or
  user id, and every input schema is strict, so a smuggled `orgId` or `userId` is refused.
- Every step reaches Neon through the tenant router, for the envelope's company and the
  database its tier uses. Row-level security applies, and every query also filters on
  `org_id = $1` (the query check proves it).
- The approval event can't choose a company. The run re-checks the approver against its own
  company right before publishing.
- Logs carry the company, request id, report id and step, never report contents.
- Publishing can't be undone, so the `approve_report` description tells the model to
  confirm with the user first.

## Known limits

- A report reads at most 50,000 order lines a year.
- There is no "reject" or "cancel" tool. A report nobody approves expires after 7 days.
- Run history in the Cloudflare dashboard is kept for 3 days on the Free plan. The report
  row in Neon stays, and `get_report_status` reads it.
- The Free plan allows 3,000 steps a day. A report uses about 5 steps plus one per 1,000
  order lines.
- The published report is a saved summary in Neon. There is no PDF or email yet.

## Resources

All new for this step, none shared with step 12:

- D1 `learn-mcp-step-13-auth` (`a25b51a5-d18a-447f-b1e7-9997c057d555`).
- KV `learn-mcp-step-13-cache` (`280981726aa8409f96ce11bc16eceeb9`).
- Hyperdrive `learn-mcp-step-13` (`3989c49dc6b54d4c9e589d3ad3d380e6`) and
  `learn-mcp-step-13-dedicated-1` (`deaa9d1559164159901758643054bafe`), with query caching
  off.
- Queues `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq`.
- The Workflow `learn-mcp-step-13-generate-sales-report`, created by the deploy.
- The Neon branch `step-13`, made from `step-12`.

To make room on the Free plan, I deleted the Hyperdrive configs
`learn-mcp-step-09-dedicated-1` and `learn-mcp-step-10-dedicated-1`. Both can be recreated
from their branches.

## Where to watch the runs

Cloudflare dashboard → **Workers & Pages** → **Workflows** →
`learn-mcp-step-13-generate-sales-report`. Each instance id is a report id (`RPT-…`). An
instance shows its status (running, waiting, complete, errored), each named step with its
result, retries and timing, and the `wait for approval` step while it waits. The log lines
(`report_started`, `report_approved`, `report_published`, `report_refused`,
`report_failed`) are under **Workers & Pages → `learn-mcp-step-13` → Logs**.

## Reflection

- **What I learned:** A Workflow is a job made of named steps that Cloudflare saves one by one, so after a crash or redeploy it picks up where it stopped instead of starting over. Because a step can run more than once, every step must give the same result if it repeats, so the report row is created when the run starts, and each later step is an update that only moves it forward (running to awaiting approval to published), so a repeat changes nothing. I also learned that a role checked at the start isn't enough for long jobs: the run re-checks in the database, right before publishing, that the approver is still an admin and the starter still a member.
- **What was hard and how I got past it:** The free plan limits. Neon, Hyperdrive and D1 were all full, so I deleted the old test branches and two old dedicated Hyperdrive configs, and used one Neon branch for live, dev and tests. Sharing that branch meant the test setup could have reset the database password and cut off the live server, so the tests reuse the saved password instead. The step 12 CI also failed because GitHub's test database ran as a superuser, which I fixed by running CI as a normal owner like Neon's.
- **What I will learn next on my own:** How Workflows back MCP Tasks in step 14, and how to show a long job's progress to the model while it runs.
