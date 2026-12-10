Live `/mcp` URL (production): https://learn-mcp-step-18.mtalha-dev.workers.dev/mcp

# Step 18 notes: deploying and testing

Staging: https://learn-mcp-step-18-staging.mtalha-dev.workers.dev/mcp (deployed by CI on every
green push to `main`). How to release and roll back is in [RELEASE.md](RELEASE.md); the manual
pass in each client is [TEST-PLAN.md](TEST-PLAN.md).

## Decisions

- **Wrangler environments, not `cf` modes.** The step README now teaches the Cloudflare CLI's
  modes in `cloudflare.config.ts`. Steps 02 to 17 of this fork are built on Wrangler 4.169.1
  and `wrangler.jsonc`, so step 18 keeps Wrangler and uses its environments: one
  `wrangler.jsonc` with the top level as dev (local only, named `learn-mcp-step-18-dev`, never
  deployed) and `env.staging` and `env.production`. Moving to `cf` is a later, separate change.
- **Nothing shared between staging and production but the code.** Each has its own Worker, D1,
  KV, four queues, Workflow, rate-limit namespace and secrets. Production also has its own Neon
  data: a separate Neon project (`learn-mcp-step-18-production`), because every branch of the
  bootcamp project is used (the free plan allows 100 projects of 10 branches each). Staging
  reuses the step-13 branch and step 13's two Hyperdrive configs, like steps 14 to 17.
- **No plain `npm run deploy`.** Only `deploy:staging` and `deploy:production`, so nobody
  deploys the dev config by accident.
- **Gradual releases with Wrangler versions.** CI uploads a version and gives it 10%, you watch,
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
typecheck, builds, retrieval eval, the whole suite) on every push and pull request;
**deploy-staging** on a green push to `main`; **release-gate** (your approval, then the
signed-in smoke test and the evals against staging, then 10% to production) and **promote**
(your approval again, then 100%).

## Releases and rollback

(Filled in after the first release and the practice rollback.)

## Testing

(Filled in after the full run.)

## Evals

(Filled in after the first run.)

## Known limits

- **workers.dev URLs** (no custom domain): (reason to be filled in).
- **Staging shares the step-13 Neon branch** with steps 13 to 17. Staging's companies are its
  own (its own D1), and row-level security keeps every company's rows apart, but a migration
  for staging also reaches those steps. Migrations stay additive.
- **Retired for room on the free plans:** D1 `learn-mcp-step-11-auth` and
  `learn-mcp-step-12-auth`, Hyperdrive `learn-mcp-step-11-dedicated-1` and
  `learn-mcp-step-12-dedicated-1`. Steps 11 and 12 are offline until they are reconnected at the
  end of the bootcamp.
- **The live smoke test reads only.** Writes, widgets and confirmations are checked by hand
  (TEST-PLAN.md).
