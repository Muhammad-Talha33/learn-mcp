# Architecture: the server's boundaries

Coding agents write most of this server's code, and nobody reads every line. So the shape of the server is governed by the rules below instead (book lesson 15.10). `scripts/check-architecture.sh` checks rules 1 to 10 and 12 to 14 on every push (`.github/workflows/step-21-ci.yml`) and fails, naming the rule, file and line, when a change crosses one. Run it yourself with `bash scripts/check-architecture.sh` (Git Bash on Windows).

**Changing a rule.** A rule and the code it governs never change in the same commit. Change the rule here first, in its own reviewed commit, and say why; then change the code. An agent may propose a rule change but never makes one.

## The layers

```
index.ts           HTTP: auth, Origin check, rate limit, /mcp; exports the Durable Object and the Workflow
  server.ts        registers every tool and widget resource for one request's tenant
    guard.ts       wraps every tool: scope, untrusted-text note, audit line, span
    *-tools.ts     the tools: validate input (Zod), check the role, call domain code with a TenantData
      inventory.ts        products, suppliers, and the stock ledger (the only writer of stock)
      purchase-orders.ts  purchase orders: pricing, every status change, history
      po-workflow.ts      the approval Workflow: waits, reminders, expiry, as service:po-workflow
      tenant.ts           who is calling: company, user, role; every org: name
      tenant-router.ts    the company's database connection (one shared database, RLS)
        db.ts             the only Postgres code: transaction, timeout, set_config
      user-state.ts       the per-user Durable Object (PO draft, write limit, spent confirmations)
      audit.ts            the only writer of audit_log, and the tool-call log line
widgets/           React MCP Apps widgets, bundled to dist/ and served as ui:// resources
scripts/           Node scripts (migrations, connector role, seed, deploy); never imported by src/
test/              Vitest in the Workers runtime; never imported by src/
```
## Rules

| # | Rule | Why | Checked by |
|---|---|---|---|
| 1 | Only `src/db.ts` imports the database driver (`pg`). Widgets never do. Scripts and tests may. | One place decides how the server reaches Postgres: through Hyperdrive, as the least-privilege role, inside a transaction. | script |
| 2 | Only `src/db.ts` opens or ends a transaction (`BEGIN`, `COMMIT`, plain `ROLLBACK`) or calls `set_config`. Savepoints (`SAVEPOINT`, `RELEASE SAVEPOINT`, `ROLLBACK TO SAVEPOINT`) are allowed inside the transaction `forTenant` opened, because they can neither end it nor change the company. | The company is set per transaction, from the verified token, with `set_config(..., true)`; a second way in could skip it. | script |
| 3 | Only `src/tenant-router.ts` calls `forTenant()` or reads `env.HYPERDRIVE`. Tools and the Workflow get a `TenantData`. | Every query goes through the one path that sets the company; a dedicated database for an enterprise client can be added there later without touching a tool. | script |
| 4 | Only `src/tenant.ts` spells the `org:` prefix of KV keys, cache entries and Durable Object names (`tenantKey`, `tenantObjectName`, `TENANT_KEY_PREFIX`). | Every name starts with the verified company, so one company can't read another's key. | script |
| 5 | Only `src/user-state.ts` reaches the Durable Object by name, and only with `tenantObjectName()`. | Object names come from the verified company and user, never from tool input. | script |
| 6 | `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET` are read only in `src/auth.ts`, `src/index.ts` and `src/server.ts`. Eval-only secrets (`ANTHROPIC_API_KEY`, `EVAL_MCP_TOKEN`) never appear in `src/` or `widgets/`. | Fewer readers, fewer places a secret can leak into a log or a result. | script |
| 7 | No tool input schema has a company, user or tenant field (`orgId`, `userId`, `org_id`, `user_id`, `organizationId`, `tenant`). | The company and user come only from the token (AGENTS.md, Multi-tenancy). | script (inline schemas) and `test/security/` (every real schema) |
| 8 | Only `src/audit.ts` writes to `audit_log`. | One writer keeps the log's shape and its no-personal-data rule in one place. | script |
| 9 | `widgets/` imports nothing from `src/`, `scripts/`, `test/` or `pg`. `src/` imports nothing from `test/` or `scripts/`, and reaches outside `src/` only for the built `../dist/` bundles. | Widgets run in the client's sandbox and must not pull in server code; the Worker must not ship test or script code. | script |
| 10 | Every `console.*` call in `src/` logs `JSON.stringify(...)`. | Workers Logs indexes JSON fields, so every line can be queried by company, request, tool and outcome (OBSERVABILITY.md). | script |
| 11 | Every approval Workflow run carries the tenant envelope (`orgId`, `userId`, `requestId`), works only in that company (`tenantData` with the envelope's company), re-reads the order before each step, and acts on its own only as `service:po-workflow` (expire, remind, mark overdue). Every action for a person (approve, send, receive, cancel) is a tool call, where the role is read from the database on that request. | The run outlives the request: the person may have been removed or demoted by then, so the run never acts for them. | tests (`test/inventory/purchase-orders.test.ts`, `test/security/`), not a search |
| 12 | Only `src/inventory.ts` writes `stock_levels` or `stock_movements`. A delivery adds stock by calling it from `src/purchase-orders.ts`. | Every change to stock is one ledger row and one balance update in the same transaction, so the movements always add up to what is on hand. | script, and the ledger test in `test/inventory/` |
| 13 | Only `src/purchase-orders.ts` writes `purchase_orders`, `purchase_order_lines` or `purchase_order_history`. | Each status change checks the current status (a rejected order can't be approved) and writes a history row, in one place. | script |
| 14 | Only `src/po-workflow.ts` reaches the `PO_APPROVALS` Workflow binding (create, get). | One place decides how a run is started, woken and read, and that its id is stored on the order. | script |

## What the check cannot catch

The top comment of `scripts/check-architecture.sh` lists it: names, imports or bindings computed at run time, SQL split across string pieces, input schemas defined in a constant elsewhere (the security tests check every real schema), behaviour such as rule 11, and code hidden in block comments. The tests and code review cover those.
