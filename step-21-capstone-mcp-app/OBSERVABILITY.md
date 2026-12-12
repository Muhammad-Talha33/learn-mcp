# Observability: where to look when something breaks

Stockroom Inventory runs as two Workers: `learn-mcp-step-21-staging` and `learn-mcp-step-21` (production). Everything here is in the Cloudflare dashboard: **Workers & Pages**, then the Worker, then the **Observability** tab (or **Observability** in the account's left menu, which covers every Worker). Workers Logs and traces are on in `cloudflare.config.ts` (`observability.logs` and `observability.traces`, sampling 1, so every request is kept while traffic is low). Both are kept for 7 days on the Free plan.

## What the server records

**One log line per tool call** (`event: "audit"`, written by `src/audit.ts`):

| Field | Meaning |
|---|---|
| `org` | The caller's company id (from the token) |
| `requestId` | One id per request; a Workflow run started by it carries the same id in its envelope |
| `user`, `role`, `client` | User id (never the email), their role in the company (`admin`, `manager`, `staff`), the OAuth client id |
| `tool` | The tool called |
| `outcome` | `ok`, `error`, `refused` or `needs_confirmation` |
| `write` | Whether the tool can change data (those calls also get an `audit_log` row) |
| `duration_ms` | How long the handler took |
| `error_type` | A label, never a message: `not_found` (an id not in the caller's company), `rejected` (the tool's own refusal, such as stock below zero or a wrong status), `forbidden` (role), `refused` (no confirmation, write limit), `insufficient_scope`, or a server error's class such as `DatabaseUnavailableError` |

Never in any line: arguments, answers, rows, emails, tokens, secrets or error messages (a Postgres message can quote row values). `test/observability/` and `test/security/` check this.

**Other lines** use the same `org` and `requestId` fields:

| `event` | Written when |
|---|---|
| `po_workflow_not_started` | An order was saved but its approval Workflow couldn't be created (the order still works; reminders and expiry are missing) |
| `po_workflow_not_reached` | A tool couldn't wake an order's run (an old sample order with no run, or a run that already ended) |
| `po_expired`, `po_overdue` | The Workflow cancelled an order nobody approved in 7 days, or marked a late delivery overdue (`actor: service:po-workflow`) |
| `rate_limited`, `request_rate_limited`, `rate_limit_unavailable` | A user hit the write limit (20 a minute) or the request limit (240 a minute), or the limiter couldn't be reached |
| `member_removed`, `member_role_changed` | An admin changed the team |
| `audit_write_failed` | The change happened, but its `audit_log` row couldn't be written |
| server errors from `recoverable()` | `tool`, error class, SQLSTATE `code`, `unavailable` |

**Traces.** Cloudflare adds spans for the request itself, KV, D1 and Durable Object calls. The server adds its own (`src/observability.ts`) where Cloudflare can't see:

| Span | Around | Attributes |
|---|---|---|
| `tool <name>` | every tool call (`src/guard.ts`) | `stockroom.org`, `mcp.tool`, `mcp.write` |
| `db.transaction`, with `db.connect` inside | every Postgres transaction through Hyperdrive (`src/db.ts`) | `stockroom.org`, `db.system`, `db.write` |
| `workflow.create`, `workflow.send_event`, `workflow.terminate`, `workflow.status` | the approval Workflow binding calls (`src/po-workflow.ts`) | `stockroom.org`, `workflow.instance_id`, `workflow.event` |

A failed span gets `error.type` (the class name) and an error status. Cloudflare doesn't carry trace context into a Workflow run, so follow a run by its `requestId` in the logs, or open it in **Workflows** (its id is stored on the order as `workflow_id`).

## Where to look, by failure

| Symptom | Where | What to search |
|---|---|---|
| A tool answers "the inventory database didn't answer" | Observability > Events (Query Builder) | `error_type` = `DatabaseUnavailableError`, or `unavailable` = true. Then **Hyperdrive** > the environment's config > Metrics, and the Neon console for the project's compute state (a cold start takes a few seconds). |
| A tool is slow | Observability > Traces | Filter the service, sort by duration, open one: compare `db.connect` (cold Neon compute or Hyperdrive) with the time inside `db.transaction` (the query). Or query `event` = `audit` and sort by `duration_ms`. |
| A user says "it refused me" | Observability > Events | `user` = their id (from `whoami`), `outcome` = `refused`; `error_type` tells forbidden (role), insufficient_scope (read-only connection) or refused (write limit, no confirmation). |
| "It says not found, but the order exists" | Observability > Events | `error_type` = `not_found` with the user's `org`: they are connected to another company (the company is fixed per connection). |
| An order never expired or never got its reminders | **Workflows** > `learn-mcp-step-21-po-approval` (or `-staging-po-approval`) > the instance in the order's `workflow_id` | Each step's status and waits; logs with `po_workflow_not_started` or `po_workflow_not_reached`. `get_purchase_order_status` shows the run's state too. |
| Too many requests (429) | Observability > Events and Workers > Metrics | `request_rate_limited` and `rate_limited` lines; the Metrics tab's 4xx count. |
| Sign-in or connection fails | Observability > Events, filtered by path `/api/auth/*`, `/authorize` or `/mcp` | HTTP status in the invocation log; D1 errors appear as spans on the request. |
| A write isn't in the audit log | Observability > Events | `audit_write_failed` |
| Errors after a deploy | Workers > the Worker > Deployments, then Metrics | Error rate by version; roll back from Deployments if needed. |

Query Builder tip: filter on fields with **Add filter** (`event`, `tool`, `org`, `outcome`, `error_type`), group by `tool` and visualize `count` or `avg(duration_ms)` for a per-tool dashboard. A log line's `$metadata.traceId` opens its trace.

## Before real traffic

Lower `headSamplingRate` (cloudflare.config.ts) for logs and traces (for example to 0.1) so a busy server stays inside the free limits, and alert on `outcome` = `error` rather than relying on sampled traces.
