# Releasing the Stockroom MCP server

How a change reaches production (`learn-mcp-step-18`) safely, how to undo it, and what to watch.
Checked against Cloudflare's docs on 2026-12-11:
[versions and deployments](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/),
[gradual deployments](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/gradual-deployments/),
[gradual deployments with Durable Objects](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/with-durable-objects/)
and [rollbacks](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/).
Everything runs through the Cloudflare CLI (`cf` 1.1.0) and `scripts/release.ts`. Versions
(`cf workers versions create`) and percentage deployments (`cf workers deployments create
--strategy percentage`) are in `cf`; two things are not yet: there is no `rollback` command (a
rollback is a deployment of the old version at 100%), and a deployment carries no message (only a
version does, so the reason for a rollback goes in NOTES.md).

## Environments

| Environment | Worker | Deployed by | Data |
| --- | --- | --- | --- |
| dev (mode `development`) | none (`npm run dev`, local) | nobody | local D1, step-13 Neon branch through `.env` |
| staging | `learn-mcp-step-18-staging` | CI, on every green push to `main` | own D1, KV, queues, Workflow; step-13 Neon branch |
| production | `learn-mcp-step-18` | CI, after your approval, 10% then 100% | own D1, KV, queues, Workflow; own Neon project |

## Versioning

- **Release number.** `package.json` `version`, semver: a new tool or field is a minor
  release, a fix is a patch, and anything that breaks a client (a tool renamed or removed, a
  field renamed, a scope changed) is a major release that needs the transition below.
- **Worker version.** Every upload gets a Cloudflare version id, tagged with the commit's
  short SHA (`--tag`) and a message (`--message`). `npm run release -- status` shows what is live.
- **Git.** The released commit is tagged in GitHub Desktop (`v1.1.0`, as well as the step tag).
- **Breaking changes go in two releases** (expand, then contract): keep the old field or tool
  and add the new one; tell clients; remove the old one in a later release. Neon migrations are
  additive only for the same reason: during a gradual rollout the old and the new code run at
  the same time against one database, and a rollback runs the old code against the new schema.

## Changelog

One entry per production release, newest first. The version ids are Cloudflare's.

| Release | Date | Commit | Version id | What changed |
| --- | --- | --- | --- | --- |
| 1.0.0 | 2026-12-10 | (working tree) | `b7a4f53e-2e14-44d0-8253-6e1c8998e4ca` | First production release of step 18: staging and production, CI/CD, gradual releases |
| 1.0.0-practice | 2026-12-10 | (working tree) | `e84a267f-91c1-43cb-9428-b2454586bfcc` | The same code, uploaded for the drill: 10%, then 100%, then rolled back to `b7a4f53e` (NOTES.md) |

## Release checklist

Before:

- [ ] The change is merged to `main`, and CI's **test** job is green (the whole suite, the
      cross-tenant suite included, and the architecture check).
- [ ] CI deployed staging and its smoke test passed.
- [ ] Any Neon migration is additive and has been applied to **staging** (step-13 branch) and
      then **production** (`npm run neon:migrate:production`) before the code that needs it.
- [ ] No Durable Object class added, renamed or removed. If one is, it can't go out as a
      gradual release (Cloudflare refuses to upload it as a version): release it on its own with
      `npm run deploy:production` (`cf deploy --mode production`), after the rest is live.
- [ ] Changelog row written.

Release (GitHub, Actions, the run for your commit):

1. **Approve `release-gate`.** CI then runs, against staging: the signed-in smoke test (the
   eval user sees its own company, and another company's order answers not found) and the
   step 17 evals, part 2 (24 read prompts; must pass 24 of 24, `evals/gate.json`). Only if both
   pass does it upload the production build from the **build** job (`cf build --mode
   production`, uploaded with `--prebuilt`, so it is exactly what was tested) and give it **10%** of production traffic, then run the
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
npm run release -- promote <new-version-id>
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
   npm run release -- rollback <last-good-version-id>
   ```

   This runs `cf workers deployments create --strategy percentage` with that version at 100.
   Add `--force` if a secret changed since that version (it passes
   `--bypass-deployment-checks`, because the old version would otherwise be refused).

3. Check: `npm run release -- status` shows that version at 100%, and
   `npm run smoke -- production` passes.
4. If CI's `promote` job is waiting, reject it. Fix the bug in a new commit; it goes through
   the whole pipeline again.
5. Write it in NOTES.md (Releases and rollback): the version ids, why, and what you saw.

## Secrets

Each environment has its own `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET`. The first deploy
(`npm run deploy:first -- <staging|production>`, run in your own terminal) made random ones and
deployed them through a temporary file that it then deleted. To rotate one, run
`npx cf workers secrets update <NAME> --worker <Worker>` in your own terminal.
Setting a secret creates and deploys a new version at once, so do it outside a gradual
release. Rotating `BETTER_AUTH_SECRET` signs everyone out; rotating `CONFIRMATION_SECRET`
cancels confirmations in flight (SECURITY.md).
