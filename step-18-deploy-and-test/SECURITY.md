# Stockroom MCP server: threat model (step 16)

This is the threat model for `learn-mcp-step-16`, Stockroom's sales assistant
on Cloudflare Workers. It lists what we protect, who might attack it, the
risks ranked by how much harm they would do, and for each risk the fix and
the test that proves it. Book chapter 17 (security) is the source for the
approach.

## What we protect

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Each company's sales data (orders, customers, products, prices, reports, policies) | Neon: shared tables with row-level security, or a dedicated database (enterprise) | A leak to another company ends Stockroom's business |
| Who belongs to which company, and their role | D1 (`AUTH_DB`, Better Auth) | Decides every permission |
| Access tokens and refresh tokens | Issued by Better Auth, held by Claude and ChatGPT | A stolen token acts as the user |
| Secrets: `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET`, the signing keys, the Neon owner connection string | Worker secrets (`cf workers secrets update`), D1 (keys), the learner's git-ignored `.env` | Each one lets someone forge sign-ins or confirmations, or bypass row-level security |
| The audit log | Neon `audit_log`, append-only | The record of who changed what |

## Who might attack

- **An outsider on the internet** with no account, who can call `/mcp` and the sign-in pages.
- **A user of another company** (a real customer of Stockroom) who tries to reach a company that isn't theirs.
- **A member of the same company** who tries to do what only an admin may do, or keeps acting after being removed or demoted.
- **Text written by someone else** that reaches the model: a customer name in an imported CSV, a display name, a policy document, event data. The model may read it as an instruction (prompt injection).
- **A web page in the user's browser** that tries to send requests to `/mcp` (cross-site requests, DNS rebinding).
- **A careless mistake**: a secret pasted into a log, a token passed on, an unbounded input.

## Risks, ranked

Ranked by harm times likelihood. The fix column names the code; the test
column names the test that fails if the fix is removed. Most tests are in
`test/security/security.test.ts`; the number in its `describe` names matches
the number of the group of risks here.

| # | Risk | Harm | Fix | Test |
| --- | --- | --- | --- | --- |
| 1 | **Cross-tenant leak**: a guessed ID, an injected company name or a shared cache returns another company's rows | Critical | Company only from the verified token (`src/tenant.ts`); row-level security forced on every business table, set per transaction; enterprise companies in their own database (`src/tenant-router.ts`); no tool takes a company or user id | `test/data-matrix.test.ts` (every tool and every table, as company A, looking for B's marker), `test/tenancy/`, security test 4 "takes no company, user or token as input" |
| 2 | **Token misuse**: a token for another server, from another issuer, or expired, is accepted | Critical | `requireMcpAuth` checks signature, issuer, audience (this server's `/mcp`) and expiry; tokens last one hour (`src/auth.ts`) | security tests 1: wrong audience, wrong issuer, expired |
| 3 | **Token passthrough**: the user's token is handed to another service, which can then act as the user | High | `toAuthInfo` sets `token: ""` (`src/tenant.ts`); no tool calls another API with the user's token | security test 1 "hands no token on to tools" |
| 4 | **Too much privilege**: a connection that should only read can change data | High | Scopes `stockroom:read` (whole endpoint, `requiredScopes`) and `stockroom:write` (every tool without `readOnlyHint: true`, by `requireScopes` in `src/guard.ts`, which fails closed); the SDK answers HTTP 403 `insufficient_scope` naming the missing scope before the handler runs. `events/subscribe` (a webhook) needs write too. The role (admin or member) is still checked by each tool, from the database | security tests 1: no read scope, read-only token gets 403 on writes, webhook subscription refused |
| 5 | **A destructive action the user didn't mean**: the model removes a member, replaces a policy document, clears a draft, cancels or approves (publishes) a report on its own, or because injected text told it to | High | Every destructive or irreversible tool asks first (`src/confirm.ts`): form elicitation where the client supports it, otherwise a two-call fallback. The user must type a word (the email, the report id, the document id, or `CLEAR`). The confirmation is a `requestState` sealed with `createRequestStateCodec` (HMAC-SHA256), bound to company, user and client, and carrying the tool, a hash of the arguments and a one-time nonce; it expires after 5 minutes and is spent in the user's Durable Object | security tests 2: missing, wrong, changed arguments, tampered, another user, another company, after demotion, reused, expired, another key, declined form, accepted form |
| 6 | **Stale authority**: a removed or demoted user, or background work started by them, keeps acting | High | Membership and role re-read from D1 on every request (`resolveTenant`); queue consumers, Workflows and the events publisher re-check the envelope's user right before each write (`checkEnvelope`); confirmations re-check the role on the confirming call | `test/tenancy/cross-tenant.test.ts` (removed member cut off), `test/queues/`, `test/workflows/`, `test/tasks/` (removal and demotion mid-run), security test 2 "after the user was demoted" |
| 7 | **Prompt injection** through data people wrote | High | Results that carry people-written text end with a note that it is data, not instructions (`UNTRUSTED_TEXT_TOOLS` in `src/guard.ts`); display names are checked at sign-up (no hidden, bidirectional or control characters, at most 100); widgets render text only through React, which escapes it. The real control is that no data can make a write happen on its own: writes need the scope, the role, and for destructive tools the user's own typed word | security tests 3: hidden characters refused, injected customer and display name marked and no write happens, an injected instruction in an imported CSV row shown as data with no order written, destructive call still asks, no raw HTML in widgets |
| 8 | **Oversized or malformed input** (huge strings, deep arrays, extra fields) | Medium | Every input schema is a Zod 4 `z.object` or `z.strictObject` with lengths, ranges and item limits | security test 4 "bounds every string, number and array" (walks `tools/list`), and security tests 4 "oversized and malformed input" (too long, wrong type, extra `org_id` field, too many items, a CSV past 100,000 characters: each refused before the tool runs) |
| 9 | **Secrets in logs or results** | High | Log lines carry ids only (`logFields`), never an email, token, argument or secret; secrets only in Worker secrets and git-ignored `.dev.vars` / `.env` | security tests 5 (spies on `console` through a whole confirmation; checks results) |
| 10 | **Cross-site requests and DNS rebinding** | Medium | `/mcp` refuses any request whose `Origin` isn't this server, Claude, ChatGPT or localhost (`src/origin.ts`); requests with no `Origin` (servers) are judged by their token | security test 7: other origin refused, Claude allowed, the allowlist table |
| 11 | **Floods** from one user starving others, or running up cost | Medium | Per-user request limit with the Cloudflare rate-limit binding (`MCP_RATE_LIMIT`, 240 per minute, keyed `org:<org>:user:<user>`), answering 429 with `Retry-After`; the exact write limit (20 per minute) in the user's Durable Object | security test 7 "answers 429", `test/user-state/rate-limit.test.ts` |
| 12 | **No record of who did what** | Medium | Every tool call is logged (ids only); every call of a write tool also gets an `audit_log` row (user, tool, client, time, outcome) that the server can insert but never change or delete; admins read it with `list_audit_log`. Background work is audited too, in the same transaction as its action: import batches and report publishing as the person they act for (`user:<id>`, after the re-check, `refused` if it failed), and the events publisher and cron sweeper under their own service identity (`service:event-publisher`), which can only publish events, never change business data | security tests 6, including "records work with no person behind it under its own service identity" and the import-batch audit row in security tests 3 |

### Residual risks (accepted, for now)

- **In the two-call fallback the model could type the word itself.** The tool's text tells it never to, and the word is specific (the email or report id), but only form elicitation guarantees a person answered. Claude and ChatGPT clients that support form elicitation get the form.
- **The audit row is written after the action, fail-open.** If the audit insert fails, the action has still happened; the failure is logged as `audit_write_failed`. Writing the audit row in the same transaction as each action would close this, at the cost of touching every tool.
- **`tasks/cancel`** (the Tasks extension) cancels a running report without a typed confirmation, because it is the client's own UI action, not a model's tool call. `cancel_sales_report` (the tool the model calls) does confirm.
- **The rate-limit binding is approximate** and counted per Cloudflare location, so a determined user spread across locations gets a little more. The write limit in the Durable Object is exact.
- **A stolen token works until it expires (one hour)** unless the user is removed from the company, which takes effect on the next request.

## Tenant isolation

- **Guessed IDs.** No tool takes a company or user id. Order refs, import ids, report ids and document ids are looked up inside the caller's company only, by row-level security, so a guessed id from another company reads as "not found", never as "forbidden" (which would confirm it exists). The data matrix guesses B's ids as A for every tool.
- **Injected company names.** The company comes only from the verified token's `org_id` claim, chosen at sign-in, re-checked against D1 membership on every request. Text that names another company (in a prompt, a CSV, a customer name) changes nothing: there is no argument to put it in. A forged token naming a company the user isn't in is refused with 403.
- **Shared caches.** Every KV key, Durable Object name and log field starts with `org:<orgId>` (`tenantObjectName`); Hyperdrive query caching is off; results that depend on the caller (skills, resources) are `cacheScope: "private"`. Confirmations are bound to company, user and client, so one cannot be replayed elsewhere.
- **Stale authority.** Membership and role are read on every request and by every background handler right before it writes. A confirmation minted while the user was an admin is refused after a demotion, because the role check runs again on the confirming call.

## Secrets and rotation

| Secret | Where | Rotate when | How |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Worker secret, per environment; `.dev.vars` locally | Leaked, or someone with access leaves; otherwise yearly | Generate 32+ random bytes, `cf workers secrets update BETTER_AUTH_SECRET --worker <staging or production Worker>`. Sessions and signed sign-in links made with the old secret stop working, so users sign in again |
| `CONFIRMATION_SECRET` | Worker secret, per environment; `.dev.vars` locally | Leaked; otherwise yearly | Generate 32+ random bytes, `cf workers secrets update CONFIRMATION_SECRET --worker <staging or production Worker>`. Confirmations in flight (at most 5 minutes old) are refused and the user is simply asked again. Never reuse `BETTER_AUTH_SECRET` for it |
| JWT signing keys | D1 (`jwks` table, private keys encrypted with `BETTER_AUTH_SECRET`) | Key compromise | Rotate through Better Auth's JWKS rotation; old public keys stay published until tokens signed with them expire (one hour) |
| Neon owner connection string | The learner's git-ignored `.env`, used only by migration scripts | Leaked, or yearly | Reset the owner role's password in the Neon console, update `.env` |
| `stockroom_app` password (Hyperdrive) | Inside the Hyperdrive configs | Leaked | `ALTER ROLE stockroom_app PASSWORD ...` as the owner, then update each Hyperdrive config with `cf hyperdrive edit` |

Never commit `.dev.vars`, `.env` or any of these values; `.dev.vars.example`
holds placeholders only. Generate secrets and pipe them straight into
`cf workers secrets update` (it reads the value from your terminal), so they are never printed.
