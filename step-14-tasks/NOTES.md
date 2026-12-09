Live `/mcp` URL: https://learn-mcp-step-14.mtalha-dev.workers.dev/mcp

# Step 14 notes: long-running sales reports as MCP Tasks

Deployed 2026-12-09 as `learn-mcp-step-14` (version ee92aa0c), with the Workflow
`learn-mcp-step-14-generate-sales-report`, the queues `learn-mcp-step-14-order-imports` and
`-dlq` (both consumers attached), D1 `learn-mcp-step-14-auth` and KV `learn-mcp-step-14-cache`.
Smoke checks: `/mcp` without a token answers 401, and both OAuth discovery documents answer 200.

## What I built

- **`generate_sales_report` as an MCP task** (extension `io.modelcontextprotocol/tasks`,
  spec 2026-07-28). The server declares the extension in `server/discover`. When a client
  declares it on the request, the tool records the report, starts the step 13 Workflow
  with the same id and answers at once with a `CreateTaskResult`
  (`resultType: "task"`, `taskId`, `status: "working"`, `ttlMs`, `pollIntervalMs`). A client
  that doesn't declare Tasks gets a plain result with the `report_id`, as the spec requires.
- **`tasks/get`** (`src/tasks.ts`) reads the report row in Neon and the Workflow instance and
  maps them to a task:
  - `running` → `working`, with progress in `statusMessage` ("Reading orders: page 2 of 5").
  - `awaiting_confirmation` → `input_required`, with an elicitation form in `inputRequests`.
  - `awaiting_approval` or `published` → `completed`, with the report as the result.
  - `refused` or `expired` → `completed` with `isError: true` (an answer the user should read).
  - `cancelled` → `cancelled`; `failed` (or a failed instance) → `failed` with a JSON-RPC error.
- **`tasks/update`** takes the answer to the confirmation form and sends it to the Workflow's
  `wait for confirmation` step as an event.
- **`tasks/cancel`** marks the report cancelled, then terminates the Workflow instance. A task
  that has already completed can't be cancelled.
- **Reports of any period up to 24 months** (`from`, `to` as `YYYY-MM`; the current year by
  default). More than 12 months asks the user first.
- **The `TaskStatus` widget** (`widgets/task-status.tsx`): progress bar while it runs, the
  confirmation notice, then revenue by month and the top products and customers, with a
  Cancel button. It polls `get_report_status` every 3 seconds through the host while the
  report is still going.
- **Fallbacks for clients without Tasks:** `start_sales_report` (with a two-call
  `confirmed: true` flow for large periods), `get_report_status` and the new
  `cancel_sales_report`.
- **Migration `0014_report_tasks.sql`** (additive): period columns, `order_lines`,
  `updated_at`, a period `CHECK`, and the status `CHECK` widened with `awaiting_confirmation`
  and `cancelled`. Every step 13 status is still allowed, so step 13 keeps working on the
  same branch.

## Decisions

- **The task id is the report id is the Workflow instance id.** One id, looked up by
  (caller's company, id) under row-level security, then checked against `started_by`.
- **Only the starter can touch a task.** Another company's task, a colleague's and a
  missing one all get the same `-32602 "Failed to retrieve task: Task not found"`. Company
  admins can't cancel someone else's task; that keeps to "only the same company and user".
- **The answer is checked twice.** `tasks/update` only accepts it from the starter (the
  tenant is resolved from the database on every request). The Workflow checks again when it
  wakes: the answer must name the starter, and the starter must still be a member right
  then. A starter removed while it waits gets the report cancelled with that reason.
- **Completed means saved.** Admin approval can take days and is a separate person's
  decision, so the task completes when the report is saved and waiting for approval.

## Client support

Tasks support (checked 2026-12-10 on https://modelcontextprotocol.io/extensions/client-matrix):
Claude (web and Desktop) and ChatGPT both have an empty Tasks cell, so neither supports the
Tasks extension yet. Neither declares it on a request, so `generate_sales_report` gives them
a plain result with the `report_id`, and they use the fallbacks (`get_report_status`,
`cancel_sales_report`, `approve_report`, and `confirmed: true` for a report of more than a
year). The TaskStatus widget follows the report in both. The Tasks path itself (task handle,
`tasks/get`, `tasks/update`, `tasks/cancel`) is proved by `test/tasks/`.

## Test plan in each client

- **Claude (Chenab, shared tier):** "Make a sales report for 2026." Check the TaskStatus
  widget shows progress, then the summary. Then "Make a report from 2025-07 to 2026-12";
  it should ask before starting. Cancel one with the widget's button.
- **ChatGPT (Potohar, enterprise):** the same prompts, and check the report is written only
  to the dedicated database.

## Testing

- `npm run typecheck` passes (Worker, tests and widgets). The four widgets build under the
  600 KB budget (task-status.html is 451.8 KB).
- Migration 0014 applied to the `step-13` branch, shared and `stockroom_enterprise_1`.
- `test/tasks` and `test/workflows`: 47 of 47 pass. They cover a task client getting a task,
  progress to completed, the plain result for a client without Tasks, `tasks/cancel`
  terminating the Workflow instance, confirmation accepted and declined, a starter removed
  while waiting (cancelled with the reason), a yes in a colleague's name (cancelled), the
  two-call fallback, and another company's, a colleague's or an admin's `tasks/get`,
  `tasks/update` and `tasks/cancel` all getting "Task not found". Step 13's approval tests
  still pass.
- Full `npm test` (2026-12-10): 449 tests, 446 run and 3 skipped. The first full run had 16
  failures. Four were real: the data matrix, the rate-limit test, the widget test and the
  cross-tenant resource list didn't yet know about `generate_sales_report`,
  `cancel_sales_report` and the TaskStatus widget. I added them, so the new write tools are
  proven to be rate-limited and in the tenant matrix. The other twelve were Neon connections
  dropping ("Connection terminated unexpectedly", about 200 ms a round trip from here), as
  in step 13. Rerunning the six affected files gave 153 of 154 passing; the one left (the
  expired-report test) hit the same Neon drop and passed alone. So every test passes,
  including the step 07 cross-tenant suite and the step 08 to 13 suites.

## Security

- No tool or tasks method takes a company or user id: both come from the verified token.
- Every task carries the tenant envelope (`orgId`, `userId`, `requestId`) in its Workflow
  params, checked by a strict schema, and every step re-checks it before touching data.
- Another company's task, a colleague's task and a missing one get the same "Task not found".
- The confirmation is re-checked when it arrives: it must come from the starter, who must
  still be a member. Approval keeps step 13's rules: the approver must still be an admin
  and the starter still a member at the moment of publishing.

## Known limits

- **Shared Neon branch.** Step 14 uses step 13's Neon branch (`step-13`) and its two
  Hyperdrive configs, because Neon and Hyperdrive are at 10 of 10 on the free plans and Neon
  won't delete a branch that has children. So migration 0014 is additive only (new nullable
  columns, a wider status `CHECK` that keeps every step 13 status), and step 13 keeps
  working. The two steps don't see each other's reports: each has its own D1, so its
  companies have different org ids. To retire later: give step 14 its own branch when the
  bootcamp ends.
- Tests reuse the saved `stockroom_app` password, as in step 13, and never reset it.
- Claude and ChatGPT don't list Tasks support yet (see Client support).
- `compatibility_date` stays 2026-12-04, the newest the pinned Wrangler 4.169.1 supports,
  as in earlier steps.
- `tasks/cancel` refuses a task that has completed (a saved report). To stop a saved report
  before an admin approves it, use `cancel_sales_report`.

## Live testing

Tested on the deployed server, 2026-12-09. Neither client supports Tasks yet, so both used
the fallback tools with the TaskStatus widget.

- **Claude, user A, Chenab (shared tier):** I ran four prompts:
  1. Progress: a 2026 report, with the widget showing the pages being read.
  2. An 18-month report (2025-06 to 2026-11): it asked to confirm first, and ran once I said yes.
  3. Cancel: a report started and then cancelled with `cancel_sales_report`.
  4. Finished report: shown, approved with `approve_report` and published.

  Report `RPT-N3DYC99X` was published.
- **ChatGPT, user B, Potohar (enterprise tier on `DEDICATED_DB_1`):** the same four prompts.
  Report `RPT-W43EMWEW` reached approval sent.
- **Isolation:** in ChatGPT as B, `get_report_status` for A's id `RPT-N3DYC99X` answered
  "No report RPT-N3DYC99X in this company". So ChatGPT did not call `cancel_sales_report`,
  and A's report was untouched. The automated suite (`test/tasks/`) covers a cross-tenant
  cancel.

Screenshots in `step-14-tasks/`:

- Claude: `claude.png`, `claude-task-progress.png`, `claude-task-confirm.png`,
  `claude-task-cancel.png`, `claude-task-done.png`.
- ChatGPT: `chatgpt.png`, `chatgpt-task-progress.png`, `chatgpt-task-confirm.png`,
  `chatgpt-task-cancel.png`, `chatgpt-task-done.png`, `chatgpt-task-done-confirm.png`,
  `chatgpt-cross-tenant.png`.

## Reflection

- **What I learned:** a long job can be one thing with three names (the task id, the report id and the Workflow instance id), so the client, the database and Cloudflare all track the same run. And a server should still work when the client doesn't support Tasks yet, through fallback tools and a progress widget.
- **What was hard and how I got past it:** sharing step 13's Neon branch on the free plan meant migration 0014 could only add columns and statuses, never change or remove them, so step 13 keeps working. And the first full test run failed 16 tests. I separated the 4 real gaps (the new tools missing from the tenant matrix and rate-limit lists) from 12 Neon connection drops by rerunning only the affected files.
- **What I will learn next on my own:** how a client that does support Tasks polls tasks/get and answers input_required, using the MCP Inspector, and then MCP Events for step 15.
