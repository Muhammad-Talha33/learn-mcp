# Stockroom Inventory: threat model (step 21)

This is the threat model for Stockroom Inventory (`learn-mcp-step-21` and `learn-mcp-step-21-staging`), an inventory and purchasing MCP app on Cloudflare Workers. It lists what we protect, who might attack it, the risks ranked by harm, and for each risk the fix and **the test that fails if the fix is removed**. It carries over step 16's controls and adds the purchasing risks: spending money without agreement, approving one's own order, and stock that stops adding up. Book chapter 17 (security) is the source for the approach.

## What we protect

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Each company's stock, products, prices, suppliers and purchase orders | Neon (one project per environment), shared tables with forced row-level security | A leak to a competitor (prices, suppliers) ends Stockroom's business |
| The company's money | Purchase orders: an approved order commits the company to pay a supplier | An order nobody meant, or one a person approved for themselves, costs real money |
| Who belongs to which company, and their role (`admin`, `manager`, `staff`) | D1 (`learn-mcp-step-21-auth`, Better Auth) | Decides every permission, including who can approve spend |
| Access and refresh tokens | Issued by Better Auth, held by Claude and ChatGPT | A stolen token acts as the user |
| Secrets: `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET`, the signing keys, the Neon owner connection strings, the `stockroom_app` passwords | Worker secrets, D1 (keys), the learner's git-ignored `.env`, the Hyperdrive configs | Each one lets someone forge sign-ins or confirmations, or bypass row-level security |
| The audit log and each order's history | Neon `audit_log` (append-only) and `purchase_order_history` | The record of who ordered, approved and received what |

## Who might attack

- **An outsider on the internet** with no account, who can call `/mcp` and the sign-in pages.
- **A user of another company** who tries to reach a company that isn't theirs, for example by guessing a supplier id or PO reference.
- **A member of the same company** who tries to do what only a manager or admin may do (approve spend, change the threshold, remove a colleague), approves their own order, or keeps acting after being removed or demoted.
- **Text written by someone else** that reaches the model: a supplier note, a purchase order note, a product name, a display name. The model may read it as an instruction (prompt injection).
- **A web page in the user's browser** that tries to send requests to `/mcp`.
- **A careless mistake**: a secret in a log, an unbounded input, a retry that orders twice or receives a delivery twice.

## Risks, ranked

Ranked by harm times likelihood. Most tests are in `test/security/security.test.ts`, whose `describe` numbers match the groups below; the rest name their file.

| # | Risk | Harm | Fix | Test |
| --- | --- | --- | --- | --- |
| 1 | **Cross-tenant leak**: a guessed supplier id, SKU or PO reference, or a shared cache, returns another company's rows | Critical | Company only from the verified token (`src/tenant.ts`); row-level security forced on every business table with `USING` and `WITH CHECK`, set per transaction (`src/db.ts`); foreign keys include `org_id`; KV keys and Durable Object names start with `org:<orgId>`; no tool takes a company or user id; another company's id answers exactly like a missing one (`NotFound`) | `test/tenancy/cross-tenant.test.ts` (every id-taking tool, word-for-word "not found", every read searched for the other company's marker, direct SQL as the connector role); security test 4 "takes no company, user or token as input" |
| 2 | **Spend nobody agreed to**: the model places a large order on its own, or because injected text told it to | Critical | An order at or over the company's approval threshold (PKR 50,000 by default) asks the user to type `ORDER` first (`placeOrder` in `src/po-tools.ts`), then waits for a manager's approval. The threshold is read from Neon inside the order's transaction, and the order is re-priced there, so a change while the user confirms can't slip through | `test/inventory/purchase-orders.test.ts`: "asks the user to type ORDER at the threshold, and saves nothing until they do", "asks with a form", "follows the company's own threshold" |
| 3 | **Approving one's own spend**, or staff approving | High | `approvePurchaseOrder` (`src/purchase-orders.ts`) refuses a manager approving an order they requested; only the admin may, and it is recorded as `self_approved` in the order and its history. Staff are refused by role, read from D1 on this request | `test/inventory/purchase-orders.test.ts` "approval rules" (staff refused, own order refused, another manager approves, admin self-approval recorded) |
| 4 | **Token misuse**: a token for another server, from another issuer, or expired | Critical | `requireMcpAuth` checks signature, issuer, audience (this server's `/mcp`) and expiry; tokens last one hour | security tests 1: wrong audience, wrong issuer, expired |
| 5 | **Token passthrough** | High | `toAuthInfo` sets `token: ""`; no tool calls another API with the user's token (Stockroom sends nothing to suppliers: "mark sent" only records it) | security test 1 "hands no token on to tools" |
| 6 | **Too much privilege**: a read-only connection changes data | High | Scopes `stockroom:read` (whole endpoint) and `stockroom:write` (every tool without `readOnlyHint: true`, by `requireScopes` in `src/guard.ts`, which fails closed): HTTP 403 `insufficient_scope` before the handler runs. Roles are checked by each tool | security tests 1: no read scope, read-only token gets 403 on writes (settings, remove member, clear draft, approve) |
| 7 | **A destructive action the user didn't mean**: remove a member, archive a product, cancel an order, throw away a draft | High | Each asks first (`src/confirm.ts`): form elicitation where the client supports it, otherwise a two-call fallback. The user types a word (the email, the SKU, the PO reference, or `CLEAR`). The confirmation is a `requestState` sealed with HMAC-SHA256 (`createRequestStateCodec`), bound to company, user and client, carrying the tool, a hash of the arguments and a one-time nonce; it expires after 5 minutes and is spent in the user's Durable Object | security tests 2: missing, wrong, changed arguments, tampered, another user, another company, after demotion, replayed on a later draft, expired, another key, declined form, accepted form; `purchase-orders.test.ts` "cancels only after the user types the order's reference" |
| 8 | **Stale authority**: a removed or demoted user keeps acting, or the Workflow acts for them later | High | Membership and role re-read from D1 on every request; a confirmation re-checks the role on the confirming call. The approval Workflow never acts for a person: it only expires, reminds and marks overdue, as `service:po-workflow`; every person's action is a tool call with a fresh role check | security test 2 "after the user was demoted"; `test/mcp-auth.test.ts` (removed member cut off, demotion seen on the next call); `purchase-orders.test.ts` "expires an order nobody approves, as its own service identity" |
| 9 | **Prompt injection** through supplier notes, PO notes, product names or display names | High | Results carrying people-written text end with a note that it is data, not instructions (`UNTRUSTED_TEXT_TOOLS` in `src/guard.ts`); display names are checked at sign-up; widgets render text only through React. The real control: no data can make a write happen, because writes need the scope, the role, and for spend or destruction the user's own typed word | security tests 3: injected supplier and PO notes are marked and cause no write; a note with an instruction is stored as a note; a fooled model's destructive call still asks; no raw HTML in widgets |
| 10 | **Stock that stops adding up**: a retried delivery counted twice, a sale below zero, a change with no record | High | Only `src/inventory.ts` writes stock (architecture rule 12), one ledger row and one balance update per change in one transaction; `confirm_delivery` is idempotent (an order is received once); stock can't go below zero; an order's status changes only through checked transitions with history (rule 13) | `purchase-orders.test.ts` "a delivery adds stock exactly once" (received twice, stock up once, ledger equals balance for every product) and "refuses a sale that would take stock below zero"; `scripts/check-architecture.sh` |
| 11 | **Ordering twice** on a retry | Medium | `create_purchase_order` takes an optional `po_ref`, and the draft makes one when it starts: a retry returns the saved order; someone else's reference is refused | `purchase-orders.test.ts` "returns the saved order on a retry with the same po_ref" |
| 12 | **Oversized or malformed input** | Medium | Every input schema is a Zod 4 object (strict where it confirms) with lengths, ranges, patterns (`PO-` and 8 characters, SKUs) and item limits | security test 4 "bounds every string, number and array" (walks `tools/list`) and "oversized and malformed input" |
| 13 | **Secrets in logs or results** | High | Log lines carry ids only (`logFields`), never an email, token, argument or secret | security tests 5 |
| 14 | **Cross-site requests and DNS rebinding** | Medium | `/mcp` refuses any `Origin` that isn't this server, Claude, ChatGPT or localhost (`src/origin.ts`) | security test 7 |
| 15 | **Floods** | Medium | Per-user request limit (`MCP_RATE_LIMIT`, 240 a minute, keyed `org:<org>:user:<user>`), 429 with `Retry-After`; the exact write limit (20 a minute) in the user's Durable Object | security test 7 "answers 429"; `test/user-state/rate-limit.test.ts` (every write tool counted, reads not) |
| 16 | **No record of who did what** | Medium | Every tool call is logged (ids only); every write also gets an `audit_log` row the server can insert but never change or delete; every order keeps its own history (requested, approved, self-approved, sent, reminded, received, cancelled, expired); admins read the audit log with `list_audit_log` | security tests 6, including "is append-only for the server's role" and "records work with no person behind it under its own service identity" |

### Residual risks (accepted, for now)

- **In the two-call fallback the model could type the word itself.** The tool's text tells it never to, and only form elicitation guarantees a person answered. Clients with form elicitation get the form.
- **The audit row is written after the action, fail-open.** If the audit insert fails, the action has happened and `audit_write_failed` is logged. The order's own history is written in the same transaction, so the purchasing record is never lost.
- **"Sent" is only a record.** Stockroom doesn't email suppliers, so a manager could mark an order sent without sending it. The history says who marked it.
- **Partial deliveries aren't supported.** A short delivery is recorded with `record_stock_movement` and the order stays open; a manager decides what to do.
- **The rate-limit binding is approximate** per Cloudflare location; the write limit in the Durable Object is exact.
- **A stolen token works until it expires (one hour)** unless the user is removed, which takes effect on the next request.

## Secrets and rotation

| Secret | Where | Rotate when | How |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Worker secret on each Worker; `.dev.vars` locally | Leaked, or someone with access leaves; otherwise yearly | Generate 32+ random bytes and run `npx cf workers secrets update BETTER_AUTH_SECRET --worker <name>` in your own terminal. Sessions made with the old secret stop working; users sign in again |
| `CONFIRMATION_SECRET` | Worker secret on each Worker; `.dev.vars` locally | Leaked; otherwise yearly | The same command with `CONFIRMATION_SECRET`. Confirmations in flight (at most 5 minutes old) are refused and the user is asked again. Never reuse `BETTER_AUTH_SECRET` |
| JWT signing keys | D1 (`jwks`, private keys encrypted with `BETTER_AUTH_SECRET`) | Key compromise | Better Auth's JWKS rotation; old public keys stay published until their tokens expire (one hour) |
| Neon owner connection strings | The git-ignored `.env`, used only by the migration, connector-role and seed scripts | Leaked, or yearly | Reset the owner role's password in the Neon console, update `.env` |
| `stockroom_app` passwords | Inside each environment's Hyperdrive config | Leaked | `npm run neon:connector:<env>` sets a new one; then update the Hyperdrive config with `npx cf hyperdrive edit` in your own terminal |

Never commit `.dev.vars`, `.env`, `hyperdrive.json` or any of these values; `.dev.vars.example` and `.env.example` hold placeholders only. `scripts/first-deploy.ts` generates the two Worker secrets into a temporary file that is deleted after the deploy, so they are never printed.
