# Architecture: the server's boundaries

Coding agents write most of this server's code, and nobody reads every line. So the shape of the server is governed by the rules below instead (book lesson 15.10). `scripts/check-architecture.sh` checks rules 1 to 10 on every push (`.github/workflows/step-19-ci.yml`) and fails, naming the rule, file and line, when a change crosses one. Run it yourself with `bash scripts/check-architecture.sh` (Git Bash on Windows).

**Changing a rule.** A rule and the code it governs never change in the same commit. Change the rule here first, in its own reviewed commit, and say why; then change the code. An agent may propose a rule change but never makes one.

## The layers

```
index.ts         HTTP: auth, Origin check, rate limit, /mcp, queue and cron handlers
  server.ts      registers every tool, resource and skill for one request's tenant
    guard.ts     wraps every tool: scope, untrusted-text note, audit line, span
    *-tools.ts   the tools: validate input (Zod), call domain code with a TenantData
      tenant.ts         who is calling: company, user, role, tier; every org: name
      tenant-router.ts  which database: the shared one or the company's own
        db.ts           the only Postgres code: transaction, timeout, set_config
      user-state.ts     the per-user Durable Object (drafts, limits, subscriptions)
      audit.ts          the only writer of audit_log, and the tool-call log line
widgets/         React MCP Apps widgets, bundled to dist/ and served as ui:// resources
scripts/         Node scripts (migrations, seed, evals); never imported by src/
test/            Vitest in the Workers runtime; never imported by src/
```

## Rules

| # | Rule | Why | Checked by |
|---|---|---|---|
| 1 | Only `src/db.ts` imports the database driver (`pg`). Widgets never do. Scripts and tests may. | One place decides how the server reaches Postgres: through Hyperdrive, as the least-privilege role, inside a transaction. | script |
| 2 | Only `src/db.ts` opens or ends a transaction (`BEGIN`, `COMMIT`, plain `ROLLBACK`) or calls `set_config`. Savepoints (`SAVEPOINT`, `RELEASE SAVEPOINT`, `ROLLBACK TO SAVEPOINT`) are allowed inside the transaction `forTenant` opened, because they can neither end it nor change the company. | The company is set per transaction, from the verified token, with `set_config(..., true)`; a second way in could skip it. | script |
| 3 | Only `src/tenant-router.ts` calls `forTenant()` or reads `env.HYPERDRIVE` and `env.DEDICATED_DB_*`. Tools get a `TenantData`. | Tools never know whether a company is on the shared or a dedicated database. | script |
| 4 | Only `src/tenant.ts` spells the `org:` prefix of KV keys, cache entries and Durable Object names (`tenantKey`, `tenantObjectName`, `TENANT_KEY_PREFIX`). | Every name starts with the verified company, so one company can't read another's key. | script |
| 5 | Only `src/user-state.ts` reaches the Durable Object by name, and only with `tenantObjectName()`. | Object names come from the verified company and user, never from tool input. | script |
| 6 | `BETTER_AUTH_SECRET` is read only in `src/auth.ts` and `src/index.ts`, `CONFIRMATION_SECRET` only in `src/server.ts`. Eval-only secrets (`ANTHROPIC_API_KEY`, `EVAL_MCP_TOKEN`) never appear in `src/` or `widgets/`. | Fewer readers, fewer places a secret can leak into a log or a result. | script |
| 7 | No tool input schema has a company, user or tenant field (`orgId`, `userId`, `org_id`, `user_id`, `organizationId`, `tenant`). | The company and user come only from the token (AGENTS.md, Multi-tenancy). | script (inline schemas) and `test/security/` (every real schema) |
| 8 | Only `src/audit.ts` writes to `audit_log`. | One writer keeps the log's shape and its no-personal-data rule in one place. | script |
| 9 | `widgets/` imports nothing from `src/`, `scripts/`, `test/` or `pg`. `src/` imports nothing from `test/` or `scripts/`, and reaches outside `src/` only for the built `../dist/` bundles. | Widgets run in the client's sandbox and must not pull in server code; the Worker must not ship test or script code. | script |
| 10 | Every `console.*` call in `src/` logs `JSON.stringify(...)`. | Workers Logs indexes JSON fields, so every line can be queried by company, request, tool and outcome (OBSERVABILITY.md). | script |
| 11 | Every queue message, Workflow run, task and event carries the tenant envelope (`orgId`, `userId`, `requestId`), and its handler re-checks the user's membership and role before each consequential action. | Background work can run after the user was removed or demoted. | tests (queues, workflows, tasks, events suites), not a search |
| 12 | Step 20: only `src/billing.ts` talks to Stripe (`api.stripe.com`), reads `STRIPE_SECRET_KEY` or `STRIPE_WEBHOOK_SECRET`, or writes a plan, a Checkout record or a Stripe event (`company_plans`, `billing_checkouts`, `stripe_events`). Everything else reads the plan through `readPlan()`. Only the operator's script (`scripts/billing-plan.ts`) and the tests write `company_plans` outside it. | A plan changes in one place, only after Stripe's verified webhook (or the operator), so no tool, prompt or screen can give a company a plan it didn't pay for, and the Stripe key has one reader. | script |

## What the check cannot catch

The top comment of `scripts/check-architecture.sh` lists it: names, imports or bindings computed at run time, SQL split across string pieces, input schemas defined in a constant elsewhere (the security tests check every real schema), behaviour such as rule 11, and code hidden in block comments. The tests and code review cover those.
