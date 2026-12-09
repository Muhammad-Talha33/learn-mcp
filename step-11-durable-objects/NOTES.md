Live `/mcp` URL: https://learn-mcp-step-11.mtalha-dev.workers.dev/mcp

# Step 11 notes: per-user state with Durable Objects

Deployed 2026-12-09 as `learn-mcp-step-11` (version b90e6846). Smoke checks: `/mcp` without a token answers 401, and both OAuth discovery documents answer 200.

Screenshots: see [Live testing](#live-testing) below.

## What I built

- **`UserState` Durable Object** (`src/user-state.ts`), one per user per company, named
  `org:<orgId>:user:<userId>` with the step 7 `tenantObjectName` helper. Both IDs come from
  the verified token through `resolveTenant`. No tool takes a company or user ID, so a caller
  can't reach someone else's object.
- **Draft orders:** `add_to_draft`, `view_draft`, `clear_draft` and `submit_draft`
  (`src/draft-tools.ts`). A user can build an order over several messages, and from more
  than one client, because the draft lives in the object and not in a chat.
- **Write limit:** at most 20 write-tool calls per user per minute (`src/write-limit.ts`),
  across all nine write tools. A refused call gets a clear 429-style error saying nothing
  was changed, when to retry, and that read tools still work.
- **Draft expiry:** an alarm clears a draft that hasn't been touched for 24 hours. The same
  alarm tidies old rate-limit entries, so an idle object removes its own storage.

## Decisions

- **SQLite-backed object, synchronous `ctx.storage.kv`.** Each method reads and writes
  without an `await` in between, so two calls can never interleave inside one object. The
  limit can't be raced, and there's no read-modify-write gap to lock.
- **The MCP server stays stateless.** `createMcpHandler` is unchanged. The object holds
  app state behind the verified identity, not an MCP session, which the 2026-07-28 spec
  removed. This is the opposite of the old `McpAgent` approach.
- **Exact sliding window**, not fixed minute buckets. The object stores the timestamps of
  the last 20 allowed writes. A refused call isn't counted, so a client that keeps
  retrying doesn't lock itself out for longer.
- **Fails closed.** If the object can't be reached, write tools are refused with a
  "try again shortly" error and a `rate_limit_unavailable` log. Read tools don't touch the
  object at all.
- **The draft holds names, not prices.** Prices are looked up from Neon when you view or
  submit, so a draft never shows an out-of-date price. Product and customer names are
  checked against Neon (scoped to the company) when they're added, so mistakes appear early.
- **`submit_draft` is safe to retry.** The draft gets one `order_ref` when it's created.
  Submitting runs the step 6 `create_order` logic inside one write transaction, and checks
  first whether that ref already exists. A retry after a lost answer (or two submits at
  once) returns the same order with `already_submitted: true` instead of making a second
  one. The draft is cleared only after the order is saved, and only if nobody changed it
  during the submit. If it was changed, it's kept with a new ref so the change isn't lost.
- **Limits on a draft:** 25 products, quantity 1 to 10,000 per line, all or nothing: a call
  that would break a limit changes nothing.
- **Durable Objects aren't a business database.** Orders still go to Neon under row-level
  security. The object only holds the unfinished draft and the limit counter.
- **compatibility_date 2026-12-04**, the newest the pinned Wrangler runtime supports (same
  as steps 3 to 10, no upgrade).

## Testing

- `test/user-state/user-state.test.ts` calls the object directly:
  - The same user ID in two companies gets two different objects, drafts and limits.
  - 30 truly simultaneous calls let exactly 20 through.
  - The window slides and refills, and refused calls aren't counted.
  - The draft survives the object being evicted.
  - The alarm clears a 24-hour-old draft, keeps a younger one, and empties idle storage.
- `test/user-state/draft-tools.test.ts` goes through `/mcp`:
  - A draft built over several calls is priced and submitted once.
  - The same draft is seen from a second client.
  - A retry and a double submit each give exactly one order.
  - Inputs that try to name a company or user are refused.
  - Tenant isolation holds for the same person in two companies and for an enterprise
    company on its dedicated database.
- `test/user-state/rate-limit.test.ts`:
  - Every write tool is limited (the test fails if a new write tool skips the limit).
  - Once the limit is used up, nothing changes, the error text is right and reads still work.
  - 25 simultaneous `clear_draft` calls let exactly 20 through.
  - The limit is per user.
- The query-check suite now covers the draft lookups too.
- CI: `.github/workflows/step-11-ci.yml`.
- Results (2026-12-09): `npm run typecheck` clean; `npm test` 20 files, 350 tests, all passed
  (about 26 minutes against the `step-11-test` Neon branch). That includes the step 07
  cross-tenant suite, step 08 search isolation, step 09 widgets and step 10 skills.
- One fix on the way: the draft tests make far more than 20 writes as one user, so they
  hit the new limit themselves. A test helper, `resetWriteLimit`, clears that user's write
  log before each test. The limit itself is still tested on its own.
- Live testing in Claude and ChatGPT: see the next section.

## Live testing

- **Claude (claude.ai, company A Chenab, shared tier):**
  - Built a draft over several messages for Ayesha Traders (10 + 6 Green Tea, 4 Basmati Rice).
  - Viewed it with prices, then submitted it as `MCP-WE4D9KHC`.
  - 30 `add_to_draft` calls in one chat hit "Rate limit reached (429) ... Try again in N seconds".
  - Get order `MCP-84YA4QEC` (B's) returned "No order ... in your company".
- **ChatGPT (company B Potohar, enterprise tier, `DEDICATED_DB_1`):**
  - Built and submitted a draft for Crescent Grocers (Black Tea, UHT Milk) as `MCP-84YA4QEC`.
  - One chat made 30 calls at about 17 per minute (1m 46s), below the limit, so no 429.
  - Two chats at once (same user, same Durable Object, one shared counter) hit the 429.
    ChatGPT stopped and told me to wait, as the error asks.
  - Get order `MCP-WE4D9KHC` (A's) returned "No order ... in your company".
- **Isolation:** each order ref is made up randomly when a draft starts and exists in only one
  company, so "not found" on the other side can't be a coincidence.
- **Screenshots:** `claude.png`, `claude-1.1.png`, `claude-1.2.png`, `claude-1.3.png`,
  `claude-2.png` (429), `claude-3.png` (B's order not found), `chatgpt.png`, `chatgpt-1.1.png`,
  `chatgpt-1.2.png`, `chatgpt-2.png` (429), `chatgpt-3.png` (A's order not found).

## Security

- Object names come only from the verified token, never from tool input. Tests show a
  smuggled `org_id`, `orgId` or `userId` argument is refused.
- Every Neon lookup the draft tools make runs inside the company's transaction, with
  row-level security and an `org_id = $1` filter.
- The write limit also slows a stolen token or a looping agent: a burst of 20 changes, then
  a 429-style error.
- No secrets in the code or in `wrangler.jsonc`. `BETTER_AUTH_SECRET` on the Worker is a fresh
  random value that was never printed.

## Known limits

- The limit is per user, not per company. A company with many users can still make many
  writes in total; a company-wide quota is a later step (step 20 billing).
- A draft can only be submitted by the user who made it. There are no shared team drafts.
- The 24-hour expiry is checked by an alarm, which can run a little late. `view_draft` can
  briefly show a draft just past 24 hours.
- Prices can change between `view_draft` and `submit_draft`. The order uses the price at
  submit time, which `submit_draft` returns.
- Clients that send tool calls one after another hit the limit only after about 20 quick
  writes. Testing it live takes a long run of small edits.

## Resources

All new for this step, none shared with step 10: D1 `learn-mcp-step-11-auth`, KV
`learn-mcp-step-11-cache`, Hyperdrive `learn-mcp-step-11` and `learn-mcp-step-11-dedicated-1`
(query caching off), and the Neon branches `step-11`, `step-11-dev` and `step-11-test`. The
free plan allows 10 Hyperdrive configs, so I deleted step 06's (`learn-mcp-step-06`); it can be
recreated from the `step-06` branch if a grader needs step 06 live again.

## Where to see the objects

Cloudflare dashboard → **Workers & Pages** → `learn-mcp-step-11` → **Durable Objects**
(or **Storage & Databases → Durable Objects**). The `UserState` namespace shows the number
of objects and their storage. Objects are named by tenant, so you won't see names in clear
text, only IDs.

## Reflection

- What I learned: a Durable Object is a small memory box for each user, named from the verified token (org + user), so a draft order can be built over several messages and the rate limit stays exact even when calls arrive at the same moment.
- What was hard and how I got past it: ChatGPT made its calls too slowly (about 17 a minute) to hit the 20-per-minute limit, so I opened two chats at once; because it's the same user, both share one Durable Object and one counter, and the 429 appeared.
- What I will learn next on my own: how Cloudflare Queues run background work like bulk imports, and how to keep it idempotent (step 12).
