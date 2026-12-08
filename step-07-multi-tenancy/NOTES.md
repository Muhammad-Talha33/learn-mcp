Live `/mcp` URL: https://learn-mcp-step-07.mtalha-dev.workers.dev/mcp (deployed 2026-12-08, version 8bb22fb8)

# Step 07 notes

## What this step adds

- **A tenant module** (`src/tenant.ts`): `{ orgId, userId, role, tier }` resolved once per request from the verified token plus one D1 query (membership, role, tier), with `tenantKey()`, `tenantObjectName()`, `TenantEnvelope` and `logFields()`. It replaces step 6's `src/identity.ts`.
- **A tenant router** (`src/tenant-router.ts`): shared-tier companies use the `HYPERDRIVE` binding; an enterprise company uses its own Hyperdrive binding (`DEDICATED_DB_1`) to its own database. It fails closed with a `503`.
- **A `tenant` table in D1** (migration `0002_tenants.sql`): a company's tier and database binding. No row means shared. Only the operator changes it, with `npm run tenant:tier`.
- **Company settings** in Neon (`db/migrations/0007_company_settings.sql`, forced RLS), cached in KV under `org:<orgId>:settings`.
- **New tools:** `list_my_companies`, `get_company_settings`, `update_company_settings` (admin), `invite_member` (admin), `remove_member` (admin) and `get_order`.
- **New pages:** `/select-company` (pick the company when connecting, for people in more than one) and `/invitation` (accept or decline an invitation).
- **Migrations run on every tenant database:** `npm run neon:migrate:*` migrates the shared database, then creates (if needed) and migrates each dedicated one in `db/tenant-databases.json`.
- **Cross-tenant tests** in `test/tenancy/`. See `TENANCY.md` for the decision record and what each test proves.

## Decisions

- `compatibility_date` stays `2026-12-04`, the newest the pinned Wrangler runtime supports (as in steps 03 to 06).
- The dedicated database is a second database (`stockroom_enterprise_1`) on the same Neon branch, not a new Neon project, to stay within the free plan's limits. `TENANCY.md` explains how a real enterprise client would get its own project with no code change.
- Invitations match the signed-in email but can't require a verified one, because the server sends no email. Written down as a known limit in `TENANCY.md`.
- SSO (`@better-auth/sso`) is skipped: it would need a new package.

## Neon and Cloudflare resources for this step

- Neon branches: `step-07` (from `step-06`, production), `step-07-dev` and `step-07-test` (both from `step-07`). Each holds the shared database `neondb`; `step-07` and `step-07-dev` also get `stockroom_enterprise_1`, created by the migrate script.
- D1 `learn-mcp-step-07-auth`, KV `learn-mcp-step-07-cache`, Hyperdrive `learn-mcp-step-07` and `learn-mcp-step-07-dedicated-1` (caching off, user `stockroom_app`).

## Testing

- 2026-12-08: `npm run typecheck` clean; `npm test` 11 files, 215 tests passed against throwaway shared and dedicated databases on `step-07-test`.
- Cross-tenant suite (`test/tenancy/`): Asma and Chen (shared tier) and Dana (enterprise, `DEDICATED_DB_1`). See `TENANCY.md` section 8 for what each test proves.
- Fixes made while getting the suite green: owner-role queries in tests filter on `org_id` (the Neon owner role bypasses RLS); a random `cf-connecting-ip` per test request (Better Auth's rate limit); raw MCP requests send the `_meta` envelope and `Mcp-Name` header the 2026-07-28 spec requires. No isolation assertion was loosened.
- Once, a full run had two 30-second timeouts (one in `data-matrix`, one in `schema`); both files passed on re-run (66 of 66). Unrelated to the change being tested: a slow database connection, not a failure.
- Final run after live testing (2026-12-08): typecheck clean; `npm test` 215 of 216 passed in about 14 minutes. The one failure was again a 30-second timeout, in `isolation.test.ts` ("never shows another company's customers, products or totals"), not a wrong answer; that file passed 9 of 9 on re-run. These timeouts come from slow connections to the remote test branch; raising the per-test timeout for the database suites would stop them.
- 2026-12-08, final: With the per-test timeout raised to 90 seconds (`vitest.config.ts`, test config only, for Neon cold starts over the network): typecheck clean; `npm test` 11 files, 216 tests, all passed (about 15.5 minutes).

## Live testing

Verified by hand on the deployed server (2026-12-08):

- **Account A, enterprise tier (Claude).** `whoami` shows the enterprise tier. `list_orders` reads 138 orders from `stockroom_enterprise_1`. `create_order` saved `MCP-JF3LMUJQ`.
- **Account B, shared tier (ChatGPT).** `get_order MCP-JF3LMUJQ` answers "not found": A's order can't be reached from B. `get_order SO-1137` returns B's own copy (both companies were seeded with the same refs, so this ref proves nothing on its own; the A-only ref above is the real check). B lists 138 orders of its own.
- **Paging (Claude).** After the cursor fix, Claude paged to the second page of `list_orders`.

Screenshots: `claude.png`, `claude-2.png`, `claude-3.png`, `claude-4.png`, `chatgpt.png`, `isolation.png`, `isolation-2.png`.

### Finding: the list_orders cursor

ChatGPT paged through `list_orders` using `next_cursor` from `structuredContent`, but Claude couldn't: the text told it to "call again with this next_cursor" without giving the value, and Claude worked from the text. Fix: the text now ends with `cursor: "<value>"` when there is a next page (still in `structuredContent` too), with a test that follows the cursor from the text to the last page. Deployed as version `8bb22fb8`.

## Security

- The company comes only from the signed token's `org_id`; membership, role and tier are re-read from D1 on every request, so removal or demotion applies on the next call.
- Forced RLS on every business table, set per transaction through one helper, via `stockroom_app` (no `BYPASSRLS`) in both the shared and the dedicated database.
- The router fails closed (`503`) and never falls back to the shared database.
- KV keys are built only by `tenantKey()` (`org:<orgId>:...`).
- No secrets in tracked files: connection strings live in the git-ignored `.env` and `.dev.vars`, and in Hyperdrive.

## Known limits

See `TENANCY.md` sections 6 and 7: invitations match email but emails aren't verified (no email sender), one connector password per branch, moving a tier moves no data, one company per connection, KV settings can be up to a minute stale, no SSO yet.

## Reflection

**What I learned.** The company never comes from the model or a tool argument: it comes only from the signed token's `org_id`, and my membership, role and tier are checked again on every request. The tenant router sends shared companies to the shared database and an enterprise company to its own, and if that database isn't connected it fails closed with a 503 instead of falling back. Row-level security still runs inside the dedicated database, so one mistake in routing isn't enough to leak data (defence in depth). And the Neon owner role skips RLS, so any test that reads as the owner has to filter by `org_id` itself.

**What was hard and how I got past it.** My first isolation check would have fooled me: both companies were seeded with the same order refs, so `SO-1137` came back for B and looked fine either way. I used a ref only company A had (`MCP-JF3LMUJQ`) instead. ChatGPT reused my company A browser session, so I cleared the site's cookies and signed up a second user. Claude couldn't page orders because the cursor was only in `structuredContent`, which I found only by testing live. I also tightened a test that would have passed even if the request failed, so it now demands a real JSON-RPC error.

**What I will learn next on my own.** How to run migrations safely across many dedicated databases: what happens if one fails halfway, and how to keep every tenant on the same version. I'll read Neon's branching and migration docs, then try it on a small experiment with two or three throwaway databases and a deliberately broken migration.
