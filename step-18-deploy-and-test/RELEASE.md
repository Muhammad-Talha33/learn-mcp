# Releasing the Stockroom MCP server

How a change reaches production (`learn-mcp-step-18`) safely, how to undo it, and what to watch.
Checked against Cloudflare's docs on 2026-12-11:
[versions and deployments](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/),
[gradual deployments](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/gradual-deployments/),
[gradual deployments with Durable Objects](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/with-durable-objects/)
and [rollbacks](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/).

## Environments

| Environment | Worker | Deployed by | Data |
| --- | --- | --- | --- |
| dev | none (`npm run dev`, local) | nobody | local D1, step-13 Neon branch through `.env` |
| staging | `learn-mcp-step-18-staging` | CI, on every green push to `main` | own D1, KV, queues, Workflow; step-13 Neon branch |
| production | `learn-mcp-step-18` | CI, after your approval, 10% then 100% | own D1, KV, queues, Workflow; own Neon project |

## Versioning

- **Release number.** `package.json` `version`, semver: a new tool or field is a minor
  release, a fix is a patch, and anything that breaks a client (a tool renamed or removed, a
  field renamed, a scope changed) is a major release that needs the transition below.
- **Worker version.** Every upload gets a Cloudflare version id, tagged with the commit's
  short SHA (`--tag`) and a message. `npm run release -- status` shows what is live.
- **Git.** The released commit is tagged in GitHub Desktop (`v1.1.0`, as well as the step tag).
- **Breaking changes go in two releases** (expand, then contract): keep the old field or tool
  and add the new one; tell clients; remove the old one in a later release. Neon migrations are
  additive only for the same reason: during a gradual rollout the old and the new code run at
  the same time against one database, and a rollback runs the old code against the new schema.

## Changelog

One entry per production release, newest first. The version ids are Cloudflare's.

| Release | Date | Commit | Version id | What changed |
| --- | --- | --- | --- | --- |
| 1.0.0 | | | | First production release of step 18: staging and production, CI/CD, gradual releases |

## Release checklist

Before:

- [ ] The change is merged to `main`, and CI's **test** job is green (the whole suite, the
      cross-tenant suite included, and the architecture check).
- [ ] CI deployed staging and its smoke test passed.
- [ ] Any Neon migration is additive and has been applied to **staging** (step-13 branch) and
      then **production** (`npm run neon:migrate:production`) before the code that needs it.
- [ ] No Durable Object class added, renamed or removed. If one is, it can't go out as a
      gradual release (Cloudflare refuses to upload it as a version): release it on its own with
      `npm run deploy:production`, after the rest is live.
- [ ] Changelog row written.

Release (GitHub, Actions, the run for your commit):

1. **Approve `release-gate`.** CI then runs, against staging: the signed-in smoke test (the
   eval user sees its own company, and another company's order answers not found) and the
   step 17 evals, part 2 (24 read prompts; must pass 24 of 24, `evals/gate.json`). Only if both
   pass does it upload the new version and give it **10%** of production traffic, then run the
   production smoke test.
2. **Watch the 10% for 15 minutes** (below). Compare the new version with the old one.
3. **Approve `promote`** to send 100%, or **reject it and roll back** (below).
4. Run the cross-client test plan (TEST-PLAN.md) on production, fill in its results table, and
   add the version id to the changelog.

By hand, without CI (the same commands, from `step-18-deploy-and-test`):

```text
npm run build
npm run release -- start v1.0.1 "what changed" 10
npm run smoke -- production
npm run release -- promote <new-version-id> "v1.0.1 to 100%"
```

## What to watch after each release

In the Cloudflare dashboard, **Workers & Pages**, **learn-mcp-step-18** (OBSERVABILITY.md has
the details):

| Where | What | Roll back if |
| --- | --- | --- |
| **Deployments** | Both versions and their percentages | a version you didn't expect is live |
| **Metrics** (filter by version) | Requests, errors, CPU and wall time, new version against old | the new version's error rate is clearly above the old one's |
| **Observability, Events**: `event = "audit"`, group by `outcome` and the version (`$workers.scriptVersion.id`) | `outcome` `error` and `error_type` counts per tool | any tool goes from no errors to errors, or `DatabaseUnavailableError` appears |
| **Observability, Events**: `event = "audit"`, sort by `duration_ms` | Slow tools | a tool's typical time doubles |
| **Observability, Traces** | `tool <name>` spans; `db.connect` against `db.transaction` | `db.connect` is slow everywhere (Hyperdrive or Neon), or new spans fail |
| **Queues** (`learn-mcp-step-18-order-imports`, `-events` and their `-dlq`) | Backlog and messages in the dead-letter queues | messages pile up in a `-dlq` |
| **Workflows** (`learn-mcp-step-18-generate-sales-report`) | Failed instances | new instances fail |

How the 10% behaves: each request picks a version by the percentages, but a Durable Object
(each user's `UserState`) stays on one version for the whole deployment, so one user's draft is
always handled by the same code. A tool call and the widget call that follows it can land on
different versions; that is fine as long as releases are additive.

## Rollback

A rollback deploys an earlier version at 100% at once. It changes code and settings only:
**data is not rolled back** (D1, KV, Neon, Durable Object storage and queue messages stay as
they are), and Cloudflare refuses it if a Durable Object class changed between the two versions
or if the old version's KV namespace or queue no longer exists. You can roll back to any of the
last 100 versions.

1. Find the last good version: `npm run release -- status` (during a 10% release it is the
   other version), or **Deployments** in the dashboard.
2. Roll back:

   ```text
   npm run release:rollback -- <last-good-version-id> --message "why"
   ```

3. Check: `npm run release -- status` shows that version at 100%, and
   `npm run smoke -- production` passes.
4. If CI's `promote` job is waiting, reject it. Fix the bug in a new commit; it goes through
   the whole pipeline again.
5. Write it in NOTES.md (Releases and rollback): the version ids, why, and what you saw.

## Secrets

Each environment has its own `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET`, set with
`wrangler secret put <NAME> --env <staging|production>` from your own terminal (NOTES.md).
Setting a secret creates and deploys a new version at once, so do it outside a gradual
release. Rotating `BETTER_AUTH_SECRET` signs everyone out; rotating `CONFIRMATION_SECRET`
cancels confirmations in flight (SECURITY.md).
