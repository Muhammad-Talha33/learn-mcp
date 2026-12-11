# Observability: where to look when something breaks

Everything here is in the Cloudflare dashboard: **Workers & Pages**, then **learn-mcp-step-19**, then the **Observability** tab (or **Observability** in the account's left menu, which covers every Worker). Workers Logs and traces are on in `cloudflare.config.ts` (`observability.logs` and `observability.traces`, sampling 1, so every request is kept while traffic is low). Both are kept for 7 days on the Free plan.

## What the server records

**One log line per tool call** (`event: "audit"`, written by `src/audit.ts`, the step 16 audit line with two fields added in step 17):

| Field | Meaning |
|---|---|
| `org` | The caller's company id (from the token) |
| `requestId` | One id per request; background work started by it carries the same id |
| `user`, `role`, `client` | User id (never the email), their role in the company, the OAuth client id |
| `tool` | The tool called |
| `outcome` | `ok`, `error`, `refused` or `needs_confirmation` |
| `write` | Whether the tool can change data (those calls also get an `audit_log` row) |
| `duration_ms` | How long the handler took |
| `error_type` | A label, never a message: `not_found`, `rejected`, `forbidden`, `refused`, `insufficient_scope`, `tool_error`, or a server error's class such as `DatabaseUnavailableError` |

Never in any line: arguments, answers, rows, emails, tokens, secrets or error messages (a Postgres message can quote row values). `test/observability/` and `test/security/` check this.

**Other lines** use the same `org` and `requestId` fields: server errors from `recoverable()` (`tool`, `error` class, SQLSTATE `code`, `unavailable`), and background work events such as `import_queue_failed`, `events_published`, `events_publish_send_failed`, `report_approval_failed` and `audit_write_failed`.

**Traces.** Cloudflare adds spans for the request itself, `fetch`, KV, D1, Durable Object and queue-send calls. The server adds its own (`src/observability.ts`) where Cloudflare can't see:

| Span | Around | Attributes |
|---|---|---|
| `tool <name>` | every tool call (`src/guard.ts`) | `stockroom.org`, `mcp.tool`, `mcp.write` |
| `db.transaction`, with `db.connect` inside | every Postgres transaction through Hyperdrive (`src/db.ts`) | `stockroom.org`, `db.system`, `db.write` |
| `queue.send` | import and events sends | `stockroom.org`, `messaging.destination.name`, `messaging.batch.message_count` |
| `queue.consume` | every queue batch (`src/index.ts`) | queue name, batch size |
| `workflow.create`, `workflow.send_event`, `workflow.status`, `workflow.terminate` | report Workflow calls (`src/report-tools.ts`, `src/tasks.ts`) | `stockroom.org` (where known), `workflow.instance_id` |

A failed span gets `error.type` (the class name) and an error status. Cloudflare doesn't carry trace context across a queue or into a Workflow, so follow background work by its `requestId` in the logs.

## Where to look, by failure

| Symptom | Where | What to search |
|---|---|---|
| A tool answers "the sales database didn't answer" | Observability > Events (Query Builder) | `error_type` = `DatabaseUnavailableError`, or `unavailable` = true. Then **Hyperdrive** > the step-13 config > Metrics for connection errors, and the Neon console for the branch's compute state. |
| A tool is slow | Observability > Traces | Filter the service `learn-mcp-step-19`, sort by duration, open one: compare `db.connect` (cold Neon compute or Hyperdrive) with the time inside `db.transaction` (the query). Or query `event` = `audit` and sort by `duration_ms`. |
| A user says "it refused me" | Observability > Events | `user` = their id (from `whoami` or the D1 `user` table), `outcome` = `refused`; `error_type` tells forbidden (role), insufficient_scope (read-only connection) or refused (rate limit, no confirmation). |
| Too many requests (429) | Observability > Events and Workers > Metrics | `request_rate_limited` (requests per minute) and `rate_limited` (writes per minute) lines; the Metrics tab's 4xx count. |
| Sign-in or connection fails | Observability > Events, filtered by path `/api/auth/*`, `/authorize` or `/mcp` | HTTP status in the invocation log; D1 errors appear as spans on the request. |
| An import never finishes | Observability > Events | `import_queue_failed`; then **Queues** > `learn-mcp-step-19-order-imports` (backlog, retries) and its `-dlq` for messages that failed every retry; `get_import_status` shows each row's outcome. |
| A webhook or event isn't delivered | Observability > Events | `events_publish_send_failed`, `events_published`; **Queues** > `learn-mcp-step-19-events` and `-events-dlq`. |
| A report is stuck | **Workflows** > `learn-mcp-step-19-generate-sales-report` > the instance (its id is the `RPT-...` report id) | Each step's status, retries and error; logs with `report_approval_failed`. |
| A write isn't in the audit log | Observability > Events | `audit_write_failed` (the change happened; the audit row didn't) |
| Errors after a deploy | Workers > learn-mcp-step-19 > Deployments, then Metrics | Error rate by version; roll back from Deployments if needed. |
| Overall health | Workers > learn-mcp-step-19 > **Metrics** | Requests, errors, CPU time and wall time per invocation. |

Query Builder tip: filter on fields with **Add filter** (`event`, `tool`, `org`, `outcome`, `error_type`), group by `tool` and visualize `count` or `avg(duration_ms)` for a per-tool dashboard. A log line's `$metadata.traceId` opens its trace.

## Before real traffic

Lower `headSamplingRate` (cloudflare.config.ts) for logs and traces (for example to 0.1) so a busy server stays inside the free limits, and keep errors visible by alerting on `outcome` = `error` rather than relying on sampled traces.
