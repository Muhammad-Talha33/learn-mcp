Live `/mcp` URL (production): https://learn-mcp-step-18.mtalha-dev.workers.dev/mcp

# Step 18 notes: deploying and testing

Staging: https://learn-mcp-step-18-staging.mtalha-dev.workers.dev/mcp (deployed by CI on every
green push to `main`). How to release and roll back is in [RELEASE.md](RELEASE.md); the manual
pass in each client is [TEST-PLAN.md](TEST-PLAN.md).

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

Both get the same sample orders (SO-1000 to SO-1137), so the cross-tenant check uses CHN-9001,
which Chenab creates in T18 and which exists only in Chenab's company.

## Staging eval companies

The release gate signs in to **staging** as a separate eval user (read-only token,
`npm run evals:token -- --github`). Its company is seeded on the step-13 branch
(Eval's company `OXcv6fGA80SvalvCg3IjB1kmpB9fFFru`: `npm run neon:seed:step13 -- <id>`, `npm run embed -- STEP13_OWNER_URL <id> chenab`; Foreign's company `qx3HJrOAbR3i6XhiO2JdsCL86D6Mamq3` the same with the potohar set). A second
staging company holds one order of its own; that ref is the GitHub variable `FOREIGN_ORDER_REF`,
which the signed-in smoke test asks for and must get "not found".

## Testing

(Filled in after the full run.)

## Evals

(Filled in after the first run.)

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
