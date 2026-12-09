# Tenancy decision record (step 07)

Stockroom's customers are companies (tenants). This record says how the server keeps one company's data away from every other company, why, and how the tests prove it.

## 1. The three isolation models

| | Shared schema + row-level security | Schema per tenant | Database (or Neon project) per tenant |
| --- | --- | --- | --- |
| **Isolation** | Logical. Every row has `org_id`; a forced policy on `app.tenant_id` hides other companies' rows. A bug in a policy or a missing `set_config` is the risk, so tests must prove it. | Stronger: tables are separate, but they share a database, roles and `search_path`. A wrong `search_path` reads another company. | Strongest: separate databases (or projects), separate connection strings. Nothing to forget in a `WHERE`. |
| **Cost** | Lowest: one database, one Hyperdrive config, one pool, whatever the number of companies. | Low storage cost, but every schema adds catalog bloat and planner work. | Highest: a database each, a Hyperdrive config each, and on Neon a project each counts against plan limits. |
| **Migrations** | One run per database. | One run per schema: hundreds of companies means hundreds of runs, and a half-finished run leaves schemas at different versions. | One run per database, same problem, but usually few of them. |
| **Noisy neighbours** | One big company's queries slow everyone in the same database. | Same: same database, same compute. | None between tenants: a dedicated database gets its own compute (its own Neon project, or branch compute). |
| **Backups and restore** | Whole database only; restoring one company means copying its rows out of a backup. | Per schema with `pg_dump -n`, but still one database's point-in-time restore. | Per tenant: restore or branch one company without touching anyone else. |
| **Compliance** | Hard to promise "your data is in its own store" or a data region per company. | Slightly easier to explain, not much easier to certify. | Easy: own database, own region, own keys, own deletion. |

## 2. The decision

- **Shared schema with forced row-level security for most companies** (the *shared* tier). Small distributors don't need, and won't pay for, their own database. Every business table has `org_id`, row-level security is enabled and forced, and the company is set per transaction with `set_config('app.tenant_id', $1, true)` in one helper (`forTenant()` in `src/db.ts`), through a connector role without `BYPASSRLS`.
- **A dedicated Neon database for the *enterprise* tier.** A large retailer that needs its data kept apart gets its own database with **the same migrations** and **the same policies**: row-level security stays on there too, as a second wall, and the tools don't change at all.
- **Schema per tenant: not used.** It costs the migration pain of many databases without their isolation.
- **Where the dedicated database lives (a deliberate saving).** In this step the dedicated database is a second database, `stockroom_enterprise_1`, on the same Neon branch as the shared one, rather than a separate Neon project. That keeps the free plan's branch and project count down (three new branches for this step) while proving the routing, the separate Hyperdrive config and the separate data. For a real enterprise client the same entry in `db/tenant-databases.json` would point at its own Neon project (own compute, region and backups); only the owner connection string and the Hyperdrive origin change, not the code.

## 3. Where the tenant comes from

1. The user picks the company **once, when they connect**. Sign-in sets a company active in the Better Auth session. Someone in more than one company is sent to `/select-company` (`postLogin` in `src/auth.ts`), which sets the chosen company active and resumes the flow; the server re-checks that the session's company is one of the user's memberships before it goes on (a session pointed at any other company goes back to the picker, and no token is issued).
2. The company goes into the access token as the `org_id` claim (`customAccessTokenClaims`), signed by the server.
3. On **every** `/mcp` request, `resolveTenant()` (`src/tenant.ts`) reads `sub` and `org_id` from the verified token and runs **one D1 query** joining `member` and `tenant`: is this user still a member of this company, with which role, on which tier and database? No membership: `403`. Role and tier are never cached between requests.
4. The resulting `Tenant { orgId, userId, role, tier, database, clientId, requestId }` is passed to the server factory, and every tool reads it from there. **No tool, resource or prompt takes a company or user ID as input**, and no tool switches company: `list_my_companies` tells the user to reconnect and pick another.

## 4. How the router picks a database

`src/tenant-router.ts` is the only code that turns a tenant into a database:

- `tier = shared` (no row in the D1 `tenant` table, the default for every new company) → the `HYPERDRIVE` binding, the shared database.
- `tier = enterprise` → the binding named in the company's `tenant` row, such as `DEDICATED_DB_1`. Only names matching `DEDICATED_DB_<n>` are looked up, and the value must really be a Hyperdrive binding.
- **It fails closed.** If an enterprise company's binding is missing, the request is answered `503` before any tool runs. It never falls back to the shared database.
- Tools only get a `TenantData` with one method, `run()`, which calls `forTenant()` on the routed database, so the company is set per transaction in **both** kinds of database.
- Only the operator moves a company between tiers (`npm run tenant:tier -- <orgId> DEDICATED_DB_1 --remote`); no tool can.

## 5. Every place the server touches company data

| Place | How it gets the tenant |
| --- | --- |
| Sales and order tools (`answer_business_question`, `compare_designs`, `describe_schema`, `list_orders`, `get_sales_summary`, `create_order`, `get_order`) | `TenantData.run()`: routed database, `app.tenant_id` set per transaction, plus their own `org_id = $1` filter (the query check proves the filters). |
| `get_company_settings`, `update_company_settings` | Neon `company_settings` under RLS, through `TenantData`; cached in KV under `tenantKey(tenant, "settings")` = `org:<orgId>:settings`, deleted on update. Admin only for the update. |
| `whoami`, `list_company_members`, `list_my_companies` | D1, filtered by the token's user and company. Members list is admin only. |
| `search_sales_policy`, `find_products`, `add_policy_document` (step 8) | `TenantData.run()` on the routed database: `policy_documents`, `policy_passages` and `products.description_embedding` are under forced RLS in the shared **and** every dedicated database (migrations 0008 and 0009 run on each), and each query also filters on `org_id = $1`. The question is embedded first, outside the database; no tool takes a company or user id. `add_policy_document` is admin only. |
| `invite_member`, `remove_member` | Better Auth's database adapter, always for `tenant.orgId`; admin only, checked against the role read on this request. |
| Resources and prompts | This server has none in step 7 (the notes resources ended at step 4). Any added later get the tenant from the same factory. |
| Workers KV | Only through `tenantKey()`, which starts every key with `org:<orgId>:` and refuses parts with a colon, so no key can fake another company's prefix. |
| Logs | `logFields(tenant)` puts `org` and `requestId` first in every log line; no rows or SQL are logged. |
| `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft` and the write rate limit (step 11) | The caller's own `UserState` Durable Object, reached only through `userStateFor()`, which names it `tenantObjectName(tenant)` = `org:<orgId>:user:<userId>` from the verified token. No tool argument is part of the name, so one person in two companies has two objects and two people never share one. Names are checked, prices read and the order saved through `TenantData.run()` as above. |
| `bulk_import_orders`, `get_import_status` and the queue consumers (step 12) | The tool reads the tenant from the verified token, records the import in Neon through `TenantData.run()` and puts `envelopeFor(tenant)` = `{ orgId, userId, requestId }` on every queue message; the CSV has no company column and every row schema is strict. The consumer has no token: it reads the envelope, re-checks the user's membership and role in D1 with `checkEnvelope()` right before each batch, and stops the import as refused if they are no longer an admin. It writes through `tenantData(env, route)`, so the envelope's company is set per transaction, its own database is used, and the import must belong to that company **and** that user. `order_imports` and `order_import_rows` are under forced RLS (migration 0012). `get_import_status` shows only the caller's own imports. |
| `start_sales_report`, `get_report_status`, `approve_report` and the `generate_sales_report` Workflow (step 13) | The tool reads the tenant from the verified token, records the report in Neon through `TenantData.run()` **before** creating the Workflow instance (same id), and passes `envelopeFor(tenant)` as the instance's only params, besides the year; the params schema is strict. The Workflow has no token: every step calls `checkEnvelope()` and writes through `tenantData(env, route)`, so the envelope's company is set per transaction and its own database is used. The save step re-checks that the starter is still a member; the publish step re-checks, right then, that the approver is still an admin of the run's company (from the params, never the event) and that the starter is still a member, and otherwise ends the report as refused with the reason. `get_report_status` and `approve_report` look the report up by (caller's company, id) before touching the Workflow binding, so another company's run gets the same "not found" as a run that doesn't exist. `sales_reports` is under forced RLS (migration 0013). |
| MCP Tasks: `generate_sales_report`, `tasks/get`, `tasks/update`, `tasks/cancel` and `cancel_sales_report` (step 14) | The task id is the report id, which is also the Workflow instance id. Every tasks method looks the report up by (caller's company from the token, id) in Neon under RLS, and then also checks `started_by` = the caller, before it touches the Workflow binding: another company's task, a colleague's task (even an admin's colleague) and a missing one all get the spec's `-32602 "Failed to retrieve task: Task not found"`. There is no `tasks/list`, and `get_report_status` lists only the caller's company. `tasks/update` sends the confirmation event with the caller's user id from the token, never from the request; the Workflow's "check confirmation" step then re-checks that the answer is from the starter and that the starter is still a member right then (from D1), and otherwise cancels the report with the reason. `tasks/cancel` marks the row cancelled first, then terminates the instance, so a cancelled task can never save or publish. Migration 0014 adds the period columns and widens the status `CHECK` (adds `awaiting_confirmation` and `cancelled`, keeps every step 13 status); grants and RLS are unchanged. |
| Later steps | `TenantEnvelope { orgId, userId, requestId }` for Workflow runs, tasks and events. |

## 6. Invitations, and their limit

`invite_member` (admin only) creates a Better Auth invitation for the company in the token and returns a link to `/invitation?id=…`, valid 48 hours. The invitee opens it, signs in or creates an account, and accepts or declines; Better Auth checks that the invitation is pending, unexpired, and that **the signed-in user's email matches the invited email** (case-insensitive). Someone signed in with another email is refused and offered a sign-out.

**Known limit: emails aren't verified.** This server has no email sender yet, so it can't confirm that a user owns the address they signed up with. The step asks for a *verified* email match; here it is an email match plus possession of the unguessable invitation link, which only the admin sees and passes on. The risk: someone who learns the link and signs up first with the invited address could join. `requireEmailVerificationOnInvitation` is set to `false` in `src/auth.ts` on purpose, with a comment pointing here. To close the gap: add an email sender (verification on sign-up), then set it to `true`.

## 7. Other known limits

- **One connector password per branch.** A Postgres role belongs to the whole Neon branch, so `stockroom_app` has one password for the shared and the dedicated database on it. A real enterprise database in its own Neon project would have its own role and password.
- **Moving a tier moves no data.** `npm run tenant:tier` only changes where queries go; rows already in the shared database stay there (hidden by the policy). Copy them across before switching a real company.
- **The company is fixed per connection.** To work in another company, the user removes and re-adds the connector, which is the point: a token speaks for one company for its whole life.
- **KV is eventually consistent.** After `update_company_settings`, another Cloudflare location may serve the old cached settings for up to a minute (the cache entry also expires after five minutes).
- **SSO is not added in this step** (it needs a new package, `@better-auth/sso`).

## 8. How the tests prove it

`test/tenancy/` runs with `npm test`, against a throwaway shared database **and** a throwaway dedicated database on the `step-13` branch, through the real OAuth flow and `/mcp`:

- `names.test.ts`: `tenantKey()`, `tenantObjectName()`, the envelope and log fields always start with the company and refuse colon tricks; the router sends shared to `HYPERDRIVE`, enterprise to its own binding, and **fails closed** for a missing or wrong binding.
- `cross-tenant.test.ts`, with Asma (shared), Chen (shared) and Dana (enterprise, `DEDICATED_DB_1`):
  - Dana is served from her own database; each database holds only its own companies' rows; a query **with no `WHERE` at all** through the router returns only the caller's company, in both databases; an unbound enterprise binding answers `503`.
  - Dana's `create_order` and `update_company_settings` write only to her database, and Asma's settings don't move.
  - Guessed order refs (`get_order` for `DE-1`, `CH-1`) answer word for word like a ref that doesn't exist; guessed resource URIs return nothing of theirs; a company id passed as a tool argument is ignored.
  - KV holds each company's settings under its own `org:<orgId>:` key, and nothing outside a company prefix.
  - Setting a company active that the user isn't in is refused; a session pointed at someone else's company never reaches consent; a token naming another company gets `403`.
  - A removed member is refused (`403`) on their very next call with the same token; a demoted admin gets "Forbidden (403)" on every admin tool and changes nothing; an admin can't remove someone from another company.
  - An invitation adds the invitee only to the inviting company, can't be accepted by another signed-in user, and `list_my_companies` shows only the caller's own memberships.
- The step 6 suites still run: the data matrix (now including `company_settings` and every new tool) and the query check (now including `get_order` and the settings read).

- Step 8 (`policy-search.test.ts`), with Imran (shared, Chenab policies: reps may give 15 percent), Javed (shared, Potohar policies: new customers get no discount) and Kiran (enterprise, Potohar policies in `DEDICATED_DB_1`): every question returns only the caller's own rules in both databases, the same question gets each company's own rule, Kiran's 15 passages are in the dedicated database and none in the shared one, a company with no policies abstains, a new document is invisible to the others, and `find_products` never returns another company's product. The data matrix and query check now cover `policy_documents`, `policy_passages` and the nearest-neighbour queries.

- Step 11 (`test/user-state/`): the same person in two companies gets two objects with separate drafts and separate write counts; two people in one company never share one; a draft built in one company is invisible in the other, the other company's customer and product read as "not found", and `submit_draft` writes only to the company in the token, in the shared database and in `DEDICATED_DB_1`. `org_id`, `orgId` and `userId` arguments are refused by the strict schemas. The data matrix lists the four draft tools and the query check covers the draft's name lookups and prices.
- Step 12 (`test/queues/`): the consumer is called through the Worker's own `queue()` handler. A duplicate delivery changes nothing; removal and demotion mid-import stop the import as refused, keep what was written before and write nothing after, even if the person is promoted again; an envelope naming a company the user isn't in, another company's import id, or another person's import writes nothing and stops nothing; an enterprise company's import is written only to `DEDICATED_DB_1`; a missing database binding is retried, never written elsewhere. `get_import_status` returns "not found" for another admin's and another company's import. The data matrix lists both import tools and tables, and the query check covers the consumer's lookups.
- Step 13 (`test/workflows/`): real local Workflow instances started through `/mcp`. An approver demoted between approval and publish, or removed after approving, gets the report refused, not published; a starter removed while the report waits, or no longer a member before the save, gets it refused; Potohar (enterprise) can neither see nor approve Chenab's run (the same words as a missing id) and an approval event naming Potohar's admin, delivered straight to Chenab's run, is refused; an enterprise company's report is written only to `DEDICATED_DB_1`; retried steps and repeated saves or publishes keep one report. The data matrix lists the three report tools and `sales_reports`, and the query check covers the Workflow's queries.
- Step 14 (`test/tasks/`): tasks through `/mcp` as a client that declares the Tasks extension. Potohar (another company) and a Chenab colleague or admin get "Task not found" for `tasks/get`, `tasks/update` and `tasks/cancel` on Chenab's task, exactly as for a missing id, and the run is untouched; `tasks/cancel` by the starter terminates the Workflow instance and leaves the report cancelled with nothing saved; a starter removed while the task waits for confirmation gets it cancelled with the reason; a yes sent in a colleague's name is refused by the run itself.

### Results

2026-12-08, `step-07-test` branch: `npm run typecheck` clean; `npm test` 11 files, 215 tests, all passed (about 11 minutes, most of it the real OAuth flow). The cross-tenant file alone: 20 of 20. Guessed `resources/read` and `prompts/get` calls get a JSON-RPC `-32601` (method not found) error object with nothing of another company in it.

Later the same day, after the `list_orders` cursor fix (216 tests): three runs each hit one 30-second timeout in a database suite (`data-matrix`, `schema`, `isolation`), never a wrong answer, and each file passed on re-run. With the per-test timeout raised to 90 seconds (`vitest.config.ts`, test config only, for Neon cold starts over the network): typecheck clean; `npm test` 11 files, 216 tests, all passed (about 15.5 minutes).
