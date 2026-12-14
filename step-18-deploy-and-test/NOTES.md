Live `/mcp` URL (production): https://learn-mcp-step-18.mtalha-dev.workers.dev/mcp

# Step 18 notes: deploying and testing

Staging: https://learn-mcp-step-18-staging.mtalha-dev.workers.dev/mcp (deployed by CI on every
green push to `main`). How to release and roll back is in [RELEASE.md](RELEASE.md); the manual
pass in each client is [TEST-PLAN.md](TEST-PLAN.md).

Defence video: https://drive.google.com/file/d/1xj-Rqf-5I7IXftCtnCOZIQMS-l5GdbXg/view?usp=drive_link

## Decisions

- **Moved to the Cloudflare CLI (`cf` 1.1.0).** Step 17 was on Wrangler. I committed the plain
  copy, ran `cf migrate --dry-run` and `cf migrate`, and resolved what it listed: D1 migrations
  now use `--dir migrations`, the Worker builds with Cloudflare's Vite plugin
  (`vite.config.ts`), types come from `cf workers types`, the tests read the config with
  `config: true`, and `wrangler` is gone from the dependencies.
- **Environments are `cf` modes.** `cloudflare.config.ts` switches on the mode, and
  `environments.ts` holds each one's Worker name, URL and resource ids: `development` and
  `test` are dev (local only, `learn-mcp-step-18-dev`, never deployed), `staging` and
  `production` are separate Workers. A bare `cf deploy` defaults to production, so every script
  passes `--mode`. CI builds each mode once (`cf build`) and deploys that build
  (`cf deploy --prebuilt`).
- **Compatibility date 2026-12-04, not the day the step was made.** The pinned Vitest plugin's
  runtime supports nothing newer, and a later date stops every test file from starting.
- **First deploys carry their own secrets.** `cf workers secrets update` needs the Worker to
  exist, so `npm run deploy:first` makes random `BETTER_AUTH_SECRET` and
  `CONFIRMATION_SECRET` values and deploys them with `--secrets-file` from a temporary file that
  it then deletes. Nothing is printed or kept.
- **Nothing shared between staging and production but the code.** Each has its own Worker, D1,
  KV, four queues, Workflow, rate-limit namespace and secrets. Production also has its own Neon
  data: a separate Neon project (`learn-mcp-step-18-production`), because every branch of the
  bootcamp project is used (the free plan allows 100 projects of 10 branches each). Staging
  reuses the step-13 branch and step 13's two Hyperdrive configs, like steps 14 to 17.
- **No plain `npm run deploy`.** Only `deploy:staging` and `deploy:production`, so nobody
  deploys the dev config by accident.
- **Gradual releases with `cf` versions.** CI uploads a version and gives it 10%, you watch,
  then approve 100% (`scripts/release.ts`). A Durable Object class change can't go out this
  way (Cloudflare refuses to upload it as a version), so it would be its own full deploy.
- **The eval gate runs only after you approve a release**, never on a push: the
  `release-gate` job uses the GitHub environment `production`, so the API key and the eval
  token are handed out only after your approval. Part 2 only (the 24 live read prompts, about
  $0.30 a run); part 1 adds nothing a release can break that part 2 misses, since tool choice
  with the real server is what part 2 measures. Limits in `scripts/evals-connector.ts`: a run
  estimated over $1 is refused, and so is one that could take step 18's total over $2.
- **A live cross-tenant check on staging.** The step 07 cross-tenant suite runs in CI on every
  push, but against CI's own Postgres. Before a release, `npm run smoke -- staging --signed-in`
  also asks the deployed staging server, as the eval user, for an order that exists only in
  the other staging company, and fails unless it answers not found.
- **The eval token in CI.** The server rotates refresh tokens (each use retires the old one,
  Better Auth's `refreshTokenReuseInterval` is 0) and an unused one expires after 30 days. So
  CI gets its own sign-in, separate from yours (`npm run evals:token -- --github` sends the
  refresh token straight into the GitHub secret through `gh`, never to the screen or disk),
  and after each use CI writes the rotated token back to the same secret with
  `EVAL_TOKEN_WRITER`, a fine-grained token that can only write this repository's secrets.

## Environments

| | dev | staging | production |
| --- | --- | --- | --- |
| Worker | none (local) | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| D1 | local | `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` |
| KV | local | `learn-mcp-step-18-staging-cache` | `learn-mcp-step-18-cache` |
| Queues | local | `learn-mcp-step-18-staging-order-imports`, `-events`, both `-dlq` | `learn-mcp-step-18-order-imports`, `-events`, both `-dlq` |
| Workflow | local | `learn-mcp-step-18-staging-generate-sales-report` | `learn-mcp-step-18-generate-sales-report` |
| Neon | step-13 branch | step-13 branch (Hyperdrive `learn-mcp-step-13`, `-dedicated-1`) | project `learn-mcp-step-18-production` (Hyperdrive `learn-mcp-step-18`, `-dedicated-1`) |
| Secrets | `.dev.vars` | `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET` | its own `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET` |
| Rate-limit namespace | 18000 | 18001 | 18002 |

## CI/CD

`.github/workflows/step-18-ci.yml`, on changes to this folder: **test** (architecture check,
typecheck, builds, retrieval eval, the whole suite) on every push and pull request; **build**
(`cf build` once per mode, a dry-run deploy of each, kept as an artifact);
**deploy-staging** on a green push to `main`; **release-gate** (your approval, then the
signed-in smoke test and the evals against staging, then 10% to production) and **promote**
(your approval again, then 100%).

## Releases and rollback

All on production (`learn-mcp-step-18`), 2026-12-10, times UTC.

| When | What | Version ids | Deployment id |
| --- | --- | --- | --- |
| 22:37 | First deploy (`npm run deploy:first -- production`) | `b7a4f53e-2e14-44d0-8253-6e1c8998e4ca` at 100% | `5aae0ece-0f3d-43f5-b59a-84a3c830135f` |
| ~22:42 | Practice release: `npm run release -- start v1.0.0-practice ... 10` uploaded a version, then a 10% split | `e84a267f-91c1-43cb-9428-b2454586bfcc` 10%, `b7a4f53e` 90% | `b9ae9047-5c39-42c8-8e9b-9b7360fde113` |
| 22:45:00 | Promote to 100% | `e84a267f` 100% | `dab7af68-d96b-4fad-a86b-036a14e30ce3` |
| 22:45:08 | **Practice rollback** (`npm run release -- rollback b7a4f53e-...`) | `b7a4f53e` 100% | `9953fd8b-c03d-4310-aee7-74f87c1b2d37` |

What I watched during the 10%: I sent 60 requests to the public metadata endpoint and queried
Workers Logs (`cf o11y telemetry query`, grouped by `$workers.scriptVersion.id` and
`$workers.outcome`) over the last 15 minutes: 62 requests on `b7a4f53e` and 6 on `e84a267f`
(about 9%, as the 10% split should give), every one `ok`, no `exception` or `error`. The public
smoke test passed at 10%, at 100%, and after the rollback, and `npm run release -- status`
showed `b7a4f53e` alone at 100% afterwards.

Why the rollback: a practice, so nothing was wrong with `e84a267f` (the same code). The drill
showed that a rollback is a new deployment (`cf` has no rollback command), takes seconds,
needs no rebuild, and leaves the data alone.

One bug found and fixed on the way: `scripts/release.ts` took the first id in `cf`'s upload
output as the new version, but the bindings table above it holds the D1 database's id, so the
script stopped after the upload. It now reads the `Worker Version ID:` line. I then gave the
uploaded version its 10% by hand with the same `cf workers deployments create` the script runs.

### The first CI release, 2026-12-11

CI run #5 ([run](https://github.com/Muhammad-Talha33/learn-mcp/actions/runs/48699181952))
released through GitHub after my approval: smoke 8 of 8 and evals 24 of 24 against staging, then
`2a5c126a-d92d-4c83-b281-27b1b8773132` at 10% beside `b7a4f53e` (02:43 UTC), then promoted to
100% (deployment `03e0be13-56e7-48bd-829d-33ed0e3c8d74`).

Runs #1 to #4 failed on the way, and each failure was fixed before the next push:

- **Run #1: no `Mcp-Name` header.** The signed-in smoke test sent `Mcp-Method` but not
  `Mcp-Name`, which the 2026-07-28 spec requires on `tools/call`, so the server refused
  `whoami` before the tool ran. Every script now builds its `/mcp` requests with
  `scripts/mcp-request.ts` (tested in `test/scripts/mcp-request.test.ts`).
- **Run #2: SQLSTATE 58000.** The cross-tenant check got error type `error`, not `not_found`.
  Workers Logs showed code 58000 after 15 s: Hyperdrive couldn't reach the sleeping staging Neon
  compute in time. `src/db.ts` now maps 58000 and class 08 (connection) errors to
  `DatabaseUnavailableError`, and the smoke test warms the database with one `list_orders`
  (one retry) before the cross-tenant check, which stays strict.
- **Runs #3 and #4: no version id.** The evals passed, but `release.ts` couldn't find the new
  version's id. Stripping colour codes (run #4) didn't help. The cause was that in CI `cf`
  prints its messages, `Worker Version ID:` included, on stderr. `release.ts` now reads
  stdout and stderr together and, if no id is there, looks up the newest version with the
  release's tag (`test/scripts/version-id.test.ts`).

Runs #3 and #4 each uploaded a version that never got traffic: `0bde27be-9ee6-4c32-b85a-639566f2fb9f`
and `a2f3127e-56e6-45c1-b2bb-4d71f4698975`. They stay unused; production served `b7a4f53e` at
100% until run #5.

## Production test companies

Production has its own D1, so both companies sign up again there and get new org ids (looked up
with `npx cf d1 raw <production D1 id> --sql "SELECT id, name FROM organization"`).

| Company | Client | Tier | Setup (from this folder) |
| --- | --- | --- | --- |
| Chenab Traders | claude.ai, Claude Desktop | shared | `npm run tenant:tier -- <chenab-org-id> shared production`, `npm run neon:seed:production -- <chenab-org-id>`, `npm run embed -- PROD_OWNER_URL <chenab-org-id> chenab` |
| Potohar Supplies | ChatGPT | enterprise, own database | `npm run tenant:tier -- <potohar-org-id> DEDICATED_DB_1 production`, `npm run neon:seed:production -- <potohar-org-id> DEDICATED_DB_1`, `npm run embed -- PROD_OWNER_URL <potohar-org-id> potohar DEDICATED_DB_1` |

Set up on 2026-12-11: Chenab Traders `VJilgNr1Fsn1riQGcEHYPkROGyo33kSL` (shared; 138 orders in
`neondb`) and Potohar Supplies `XzLv9rKmlpymGlMfZ3Y7zmRnuq4V3JzB` (enterprise, `DEDICATED_DB_1`;
138 orders in `stockroom_enterprise_1` and none in the shared database). Both renamed in the
production D1, each with 15 policy rules and 13 embedded product descriptions.

Both get the same sample orders (SO-1001 to SO-1138), so the cross-tenant check uses CHN-9001,
which Chenab creates in T18 and which exists only in Chenab's company.

## Staging eval companies

The release gate signs in to **staging** as a separate eval user (read-only token,
`npm run evals:token -- --github`). Its company is seeded on the step-13 branch
(Eval's company `OXcv6fGA80SvalvCg3IjB1kmpB9fFFru`: `npm run neon:seed:step13 -- <id>`, `npm run embed -- STEP13_OWNER_URL <id> chenab`; Foreign's company `qx3HJrOAbR3i6XhiO2JdsCL86D6Mamq3` the same with the potohar set). A second
staging company holds one order of its own; that ref is the GitHub variable `FOREIGN_ORDER_REF`,
which the signed-in smoke test asks for and must get "not found".

## Testing

CI: every push runs the typecheck, the architecture check and the whole suite (the cross-tenant
suite and the step 08 to 17 suites included) on a local Postgres; run #5 passed all of it
([run #5](https://github.com/Muhammad-Talha33/learn-mcp/actions/runs/48699181952)).

Live tests on production, 2026-12-11 (rows from [TEST-PLAN.md](TEST-PLAN.md)):

| Row | Client and company | Result | Evidence |
| --- | --- | --- | --- |
| T08 `list_orders` | claude.ai as Chenab Traders | Pass: orders table widget | `claude.png` |
| T10 `get_sales_summary` | ChatGPT as Potohar Supplies | Pass: sales chart widget | `chatgpt.png` |
| T18 `create_order` | claude.ai as Chenab Traders | Pass: CHN-9001 created | |
| S1 cross-tenant | ChatGPT as Potohar Supplies asks for CHN-9001 | Pass: "not found" | `chatgpt-2-cross-tenant.png` |

Failed: none.

Not done: T01 to T07, T09, T11 to T17, T19 to T33, S2 to S4, and the Claude Desktop pass, so
`claude-2-order-form.png`, `claude-3-confirmation.png`, `claude-4-report-task.png`,
`claude-desktop.png` and `chatgpt-3-enterprise.png` aren't taken.

## Evals

The release gate runs part 2 of the step 17 evals (24 prompts through the Claude API's MCP
connector) against staging, only after I approve a release in GitHub. It needs 24 of 24.

| CI run | Result | Cost |
| --- | --- | --- |
| #1, #2 | Stopped at the smoke test, before the evals | $0 |
| #3 | 24 of 24 (release then failed: no version id) | $0.275 |
| #4 | 24 of 24 (release then failed: no version id) | $0.288 |
| #5 | 24 of 24, released | $0.275 |

Step 18 total: $0.838, under the $2 cap.

## Known limits

- **workers.dev URLs, no custom domain.** I don't own a domain on Cloudflare, and a custom
  domain needs a zone on the account, so both environments use `*.workers.dev`. With a domain,
  production would declare it under `domains` in `cloudflare.config.ts` and `cf deploy` would
  attach it; `BETTER_AUTH_URL` and every client's connector URL would then change.
- **`cf` has no rollback command and no deployment message yet.** Rollbacks are deployments of
  the old version at 100% (`npm run release -- rollback`), and their reasons are recorded here.
- **Staging shares the step-13 Neon branch** with steps 13 to 17. Staging's companies are its
  own (its own D1), and row-level security keeps every company's rows apart, but a migration
  for staging also reaches those steps. Migrations stay additive.
- **Retired for room on the free plans:** D1 `learn-mcp-step-11-auth` and
  `learn-mcp-step-12-auth`, Hyperdrive `learn-mcp-step-11-dedicated-1` and
  `learn-mcp-step-12-dedicated-1`. Steps 11 and 12 are offline until they are reconnected at the
  end of the bootcamp.
- **The live smoke test reads only.** Writes, widgets and confirmations are checked by hand
  (TEST-PLAN.md).

## Reflection

- **What I learned:** I learned how to run one server as fully separate environments: staging and production share only the code, with their own Worker, D1, KV, queues, Workflow, secrets and Neon data. I moved the step from Wrangler to the cf CLI mid-step and made staging and production `cf` modes. CI now builds once and deploys that same build. I did a real gradual release on production (10%, which Workers Logs confirmed as 6 of 68 requests, then 100%) and a practice rollback, and saw that a rollback is just a new deployment of the old version that leaves the data alone.
- **What was hard and how I got past it:** The first release gate failed. My smoke test didn't send the `Mcp-Name` header that the 2026-07-28 spec requires on tool calls, so the server refused the call before the tool ran. I moved the request-building into one helper that every script uses, and added a test that sends a request without the header and expects it to be refused. Run #2's cross-tenant check failed with error type "error", not "not_found". The logs showed SQLSTATE 58000: Hyperdrive couldn't reach the sleeping staging Neon compute in time. I mapped 58000 and connection errors to "database unavailable" and made the smoke test warm the database first, while keeping the cross-tenant check strict. Runs #3 and #4 passed the evals but couldn't start the release: release.ts couldn't find the new version id. My first fix (stripping colour codes) was a guess and didn't work, and it cost an extra eval run. Reading cf's source showed it prints its messages on stderr, so the script now reads stdout and stderr and falls back to looking the version up by its tag. Lesson: find the cause before changing code. My test plan named products that weren't in the seed (Packing Tape, Bubble Wrap), so `create_order` rightly refused them; I checked every name against the seed migration. `gh secret set` stopped with a 'multiple remotes' error; `gh repo set-default` didn't fix it, but setting GH_REPO to my fork before the command did. With little Claude API credit left, I kept the eval gate to part 2, ran it only after my approval of a release, and kept a cost ledger with a $1 per-run and $2 step limit; the three gate runs cost about $0.84 together, under the $2 cap.
- **What I will learn next on my own:** how to put a custom domain on a Worker, so production doesn't depend on workers.dev, and how to watch a gradual release with an automatic stop when errors rise, instead of reading the logs by hand.
