# Step 06 notes

Live `/mcp` URL: https://learn-mcp-step-06.mtalha-dev.workers.dev/mcp

## What this step adds

- **Hyperdrive** in front of Neon (binding `HYPERDRIVE`, query caching off). The Worker holds no connection string; `src/db.ts` asks the binding for one per call.
- **Three Neon branches:** `step-06` (production, made from `step-05`), `step-06-dev` (made from `step-06`, used by `npm run dev`) and `step-06-test` (each `npm test` run makes and drops its own database there).
- **Two roles:** the owner (`neondb_owner`) runs migrations and seeds from `.env`; `stockroom_app` is the only role the Worker uses. It is created in SQL by migration `0006` with `NOBYPASSRLS`, can read and write business rows, and can't change the schema, `TRUNCATE` or run our functions.
- **New tools:** `list_orders` (filters, cursor pagination, a summary of the whole match), `get_sales_summary` (totals by month, product or customer) and `create_order` (strict validation, one transaction, price copied from the catalog).
- **Row-level security** forced on all six business tables, with `USING` and `WITH CHECK` on `app.tenant_id`.

## Decisions


- `compatibility_date` stays `2026-12-04`, the newest the pinned Wrangler runtime supports (same as steps 03 to 05), rather than upgrading Wrangler.
- Script-only connection strings live in `.env`, not `.dev.vars`, so they never become Worker variables. `.dev.vars` holds only `BETTER_AUTH_URL` and `BETTER_AUTH_SECRET`.
- No `DATABASE_URL` secret in this step: the Worker goes straight to Hyperdrive, so there is no temporary secret to delete.
- The connector's password is set by `npm run neon:connector:*`, which writes it only into `.env`. A migration can't hold it, because migrations are committed.
- `copy_demo_sales` was rewritten (migration `0006`) to switch company inside its transaction, because under forced RLS one transaction sees one company at a time.

## How row-level security works in this code

1. **Where the company is set.** `forTenant()` in `src/db.ts` opens one transaction per tool call through Hyperdrive and runs `SELECT set_config('app.tenant_id', $1, true)` with `identity.orgId`, which comes from the verified access token (`src/identity.ts`), never from tool input. `true` makes it last only until `COMMIT` or `ROLLBACK`, so a pooled connection never carries a company into someone else's call. Every tool calls `forTenant()`; none opens a connection any other way.
2. **Which policy checks it.** Migration `db/migrations/0006_least_privilege_and_rls.sql` turns on `ENABLE` and `FORCE ROW LEVEL SECURITY` for each business table and adds the policy `tenant_isolation`: `USING (org_id = current_setting('app.tenant_id', true))` decides which rows a query can see, update or delete, and the same `WITH CHECK` decides which rows it may write. With no company set the setting is null, so nothing matches (it fails closed).
3. **Which tests prove it.** `test/data-matrix.test.ts` acts as company A through `stockroom_app` against every table (read, update, delete, insert, move a row to B, no company set) and every tool, and checks the role has no `BYPASSRLS`. `test/query-check.test.ts` removes the policies inside a rolled-back transaction and proves every tool query still filters on `org_id` by itself.

## Testing

- `npm run typecheck` and `npm test` pass: 175 tests in 9 files. Each run makes its own database on the `step-06-test` branch, migrates it, gives `stockroom_app` a random password and drops the database at the end.
- The Worker under test reaches that database through the local Hyperdrive binding **as `stockroom_app`**, so every tool call in the tests goes through row-level security exactly as in production.
- Test files run one at a time (`fileParallelism: false`): the query check holds table locks while it lifts the policies, and the local Hyperdrive proxy dropped connections when several files opened many at once.
- `test/data-matrix.test.ts`: the role's attributes (no `BYPASSRLS`, no superuser, no memberships), what it can't do (schema changes, `TRUNCATE`, our functions), the policy catalog, then every table as company A (read, update, delete, insert for B, move a row to B, no company set) and every tool as company A, with company B's rows planted.
- `test/query-check.test.ts`: removes the policies in a rolled-back owner transaction and runs every tool's real queries as company A.
- `test/order-tools.test.ts`: paging (every page, no duplicates, totals match), filters, cursor misuse, summaries, `create_order` success and refusals, and `forTenant()` rolling back.
- **In the clients:** I signed up on the deployed server, seeded my company with `npm run neon:seed:step06 -- <orgId>`, then in both Claude and ChatGPT paged through orders, got a sales summary and created an order. Screenshots in this folder: `claude.png`, `claude-2.png`, `claude-3.png`, `claude-4.png`, `claude-5.png` and `chatgpt.png`.

### Which check catches which bug

I planted each bug, ran the tests, then put the code back.

| Planted bug | Data matrix | Query check | Other tests |
| --- | --- | --- | --- |
| `WITH CHECK (true)` on `orders` (migration 0006) | **Fails** (3 tests): the insert for B succeeds, the policy catalog shows `with_check` differs from `qual`, and B sees A's sneaky order | passes | |
| `answer_business_question` queries on its own client, outside `forTenant()` | **Fails**: "finds A's own data" gets no rows, because with no company set the policies hide everything (it fails closed, so it doesn't leak, but the tool is broken) | passes | `sales-tools.test.ts` fails (14 tests) |
| `list_orders` loses `o.org_id = $1` from its `WHERE` | passes: row-level security still hides B's rows, so every answer is right | **Fails**: with the policies lifted, list_orders returns B's "Quokka" order | |

Two things I learned from this:

- The matrix first missed the second bug. A tool that returns nothing never leaks, so "contains no B data" passed. I added a check that every business question returns some of A's rows, and that no tool call is an error; then the matrix caught it.
- The "move A's row to B" test passed even with `WITH CHECK (true)`: an `UPDATE` with a `WHERE` reads the table, so PostgreSQL also checks the new row against `USING`. The insert test is the one that catches a weak `WITH CHECK`.

## Security

- The Worker holds no connection string. It connects only through the `HYPERDRIVE` binding, whose origin user is `stockroom_app` (query caching off). The owner's strings live only in the git-ignored `.env`, for migrations and seeds.
- `stockroom_app`: `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT`, `CONNECTION LIMIT 100`, no role memberships. It may read and write the five business tables and read `staging.flat_sales`, nothing else. Its password is random, set by a script and written only to `.env`.
- Row-level security is enabled and forced on all six tables, so it also applies to the owner. A query with no company set sees nothing.
- Lesson 19.10's gaps: no role may `TRUNCATE` (row-level security doesn't apply to it); `EXECUTE` is revoked from `PUBLIC` on every function, so the connector can't run `copy_demo_sales`; no `SECURITY DEFINER` functions and no views that aren't `security_invoker` (a test checks the catalog); "not found" errors read the same for another company's row and for no row at all.
- Errors in logs carry only the tool name, the error's name and its SQLSTATE code, never rows or SQL.
- Every transaction sets `statement_timeout = 5s`; read-only tools use `BEGIN READ ONLY`.
- `create_order` takes its price from the catalog, never from input, and refuses duplicate products, future dates and reused order references.

## Confirming requests go through Hyperdrive

- `npx wrangler hyperdrive get 3152c7e1b71f49149994c865ad2e0b5d` shows the config `learn-mcp-step-06` pointing at the `step-06` branch's direct host as user `stockroom_app`, with `"caching": { "disabled": true }`.
- After a few tool calls, the Cloudflare dashboard (**Storage & databases**, **Hyperdrive**, `learn-mcp-step-06`, **Metrics**) shows the queries and connections.
- In Neon's SQL editor on `step-06`, `SELECT usename, application_name, state FROM pg_stat_activity WHERE usename = 'stockroom_app';` shows Hyperdrive's pooled connections while the server is in use.

## Known limits

- `compatibility_date` is `2026-12-04`, not today: the pinned Wrangler can't run anything newer.
- `create_order` can't edit or cancel an order; that needs a confirmation step (step 16).
- `list_orders` filters on customer and product with `ILIKE`, which scans; fine for this data, but a big company would need trigram indexes.
- A full test run takes about 7 to 8 minutes, because test files run one at a time against a real Neon database.
- Company B in the tests is a handful of planted rows, not a full second data set.
- The tenant still comes from the single company in the token. Choosing a company per connection and dedicated databases come in step 7.

## Reflection

- **What I learned:** row-level security is only as good as its checks: a policy with `WITH CHECK (true)` still lets one company write another's rows, and a query missing its `org_id` filter passes every tool test while the policy hides the leak, so it takes a separate query check to see it.
- **What was hard and how I got past it:** my first data matrix missed the query that ran outside `forTenant()`, because an empty answer never leaks; planting the bug showed the gap, and I added a check that company A still gets its own rows. Flaky local connections were the other problem, fixed by running the test files one at a time.
- **What I will learn next on my own:** how dedicated databases and a tenant router (step 7) keep the same guarantees, and how Hyperdrive pools connections under real load.
