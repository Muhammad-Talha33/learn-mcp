# Releasing Stockroom Inventory

How a change reaches production (`learn-mcp-step-21`) safely, how to undo it, and what to watch.
Modelled on step 18's RELEASE.md, simpler where step 21 is: production is deployed at 100%
after your approval, with no 10% stage and no evals in CI (they cost money; the eval set is run
by hand, NOTES.md). Checked against Cloudflare's docs on
[versions and deployments](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/)
and [rollbacks](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/).
Everything runs through the Cloudflare CLI (`cf` 1.1.0), `.github/workflows/step-21-ci.yml` and
`scripts/release.ts`. `cf` has no `rollback` command: a rollback is a deployment of the earlier
version at 100%.

## Environments

| Environment | Worker | Deployed by | Data |
| --- | --- | --- | --- |
| dev (mode `development`) | none (`npm run dev`, local) | nobody | local D1 (`jwks_dev` signing keys), Neon dev branch through `.env` |
| staging | `learn-mcp-step-21-staging` | CI, on every green push to `main` | own KV, Hyperdrive, Durable Objects and Workflow; staging Neon project; signing keys in `jwks_staging` |
| production | `learn-mcp-step-21` | CI, after your approval, at 100% | own KV, Hyperdrive, Durable Objects and Workflow; production Neon project; signing keys in `jwks` |

The D1 sign-in database `learn-mcp-step-21-auth` is **shared** by all three remote modes (the
Free plan's 10 D1 databases are used up, NOTES.md). Each environment keeps its own token-signing
keys in its own table, so neither can read the other's (NOTES.md, Known limits). Because the
database is shared, **a D1 migration reaches staging and production at the same moment**.

## Versioning

- **Release number.** `package.json` `version`, semver: a new tool or field is a minor release,
  a fix is a patch, and anything that breaks a client (a tool renamed or removed, a field
  renamed, a scope changed) is a major release, done in two releases (below).
- **Worker version.** Every CI deploy is tagged with the commit's short SHA (`--tag`) and a
  message. `npm run release -- status` shows what production serves.
- **Git.** The released commit is tagged in GitHub Desktop (`v1.1.0`, as well as `step-21-done`).
- **Breaking changes go in two releases** (expand, then contract): add the new field or tool
  and keep the old one; tell clients; remove the old one in a later release.
- **Widgets.** Each widget's `ui://` URI carries a hash of its HTML, so a redesign is a new URI
  and Claude can't keep showing the old look (NOTES.md). Tool names never change for a redesign.

## Migrations stay additive

D1 and Neon migrations only ever **add**: a new table, a new nullable column, a new index, a new
policy. They never drop, rename or tighten what the live code uses. Two reasons:

- **The live code meets the new schema first.** Migrations are applied by hand *before* the
  code that needs them is pushed, so the version that is live must keep working on the new
  schema. With a shared D1, that includes production's code meeting a migration made for
  staging.
- **A rollback runs the old code against the new schema.** A rollback changes code only, never
  data, so it is safe only if the old code still works on today's schema.

Removing something is a contract release: stop using it in one release, drop it in a later one,
after the rollback window you care about has passed.

## Changelog

One entry per production release, newest first. The version ids are Cloudflare's.

| Release | Date | Commit | Version id | What changed |
| --- | --- | --- | --- | --- |
| 1.0.0 | 2026-12-12 | (working tree) | `5ff32347-322b-4b6f-855e-47cb68858c11` | Widget URIs carry a content hash, so clients fetch a redesign |
| 1.0.0 | 2026-12-12 | (working tree) | `c74736b9` | Stockroom widget theme; one signing-key table per environment (D1 migration 0003) |

## Release checklist

Before you push to `main`:

- [ ] The change is reviewed, and the tests pass on your machine (`npx vitest run`, the
      cross-tenant suite included) and the architecture check holds.
- [ ] **Apply any D1 migration by hand before pushing the code that needs it**
      (`npm run db:migrate:remote`). CI never runs D1 migrations: the D1 is shared, so a
      migration run in the staging job would reach production before you approve it. Check it is
      additive (above).
- [ ] **Apply any Neon migration by hand**, additive, to staging (`npm run neon:migrate:staging`)
      and then production (`npm run neon:migrate:production`), before the code that needs it.
- [ ] No Durable Object class (`UserState`) or Workflow class (`PurchaseOrderApproval`) is added,
      renamed or removed. If one is, release it on its own and know that a rollback across it is
      refused by Cloudflare.
- [ ] No secret needs to change. Secrets are never set from CI (Secrets, below).
- [ ] `package.json` `version` raised, and a changelog row written.

Release (GitHub, **Actions**, the run for your commit):

1. CI runs **test**, then **build** (each mode built once; every later job deploys exactly these
   files), then **deploy-staging** and the staging smoke test.
2. **Check staging yourself**: open a new chat on the staging connector and try the four
   widgets (the dashboard, the stock table, the reorder form and a purchase order), signed in to
   a staging company.
3. **Approve `deploy-production`.** It writes the live version and its rollback command to the
   job summary, deploys production at 100%, and runs the production smoke test.
4. **Watch for 15 minutes** (below). Roll back if anything in the table goes wrong.
5. Open a new chat on the production connector and check one widget and one write (a reorder
   draft). Add the version id to the changelog, and tag the commit in GitHub Desktop.

To stop a release, reject `deploy-production`: production keeps the version it has.

By hand, without CI (from `step-21-capstone-mcp-app`, never the `deploy:first` scripts):

```text
npm run deploy:staging
npm run smoke:staging
npm run release -- status
npm run deploy:production
npm run smoke:production
```

## What to watch after each release

In the Cloudflare dashboard, **Workers & Pages**, **learn-mcp-step-21** (OBSERVABILITY.md has
the details):

| Where | What | Roll back if |
| --- | --- | --- |
| **Deployments** | The version serving 100% | a version you didn't expect is live |
| **Metrics** (filter by version) | Requests, errors, CPU and wall time, new version against the old one | the error rate is clearly above the old version's |
| **Observability, Events**: `event = "audit"`, group by `outcome` and `error_type` | Errors per tool | a tool goes from no errors to errors, or `DatabaseUnavailableError` appears |
| **Observability, Events**: `event` is `po_workflow_not_started`, `audit_write_failed` or `rate_limit_unavailable` | Purchase orders whose approval Workflow didn't start, lost audit rows, the rate limiter failing | any appears after the release |
| **Observability, Events**: `event = "audit"`, sort by `duration_ms` | Slow tools | a tool's typical time doubles |
| **Observability, Traces** | `tool <name>` spans; `db.connect` against `db.transaction` | `db.connect` is slow everywhere (Hyperdrive or Neon), or new spans fail |
| **Workflows** (`learn-mcp-step-21-po-approval`) | Failed instances | new instances fail |
| **A new chat** in Claude | Sign-in and a widget | sign-in fails, or a widget doesn't render |

## Rollback

A rollback deploys an earlier version at 100% at once. It changes code and settings only:
**data is not rolled back** (D1, KV, Neon, Durable Object storage and Workflow instances stay as
they are), which is why migrations stay additive. Cloudflare refuses one if a Durable Object
class changed between the two versions. You can roll back to any of the last 100 versions.

1. Find the last good version: the **deploy-production** job's summary (it records the version
   that was live before), `npm run release -- status` before the release, or **Deployments** in
   the dashboard.
2. Roll back, from `step-21-capstone-mcp-app` on your machine:

   ```text
   npm run release -- rollback <last-good-version-id>
   ```

   This runs `cf workers deployments create --worker learn-mcp-step-21 --strategy percentage`
   with that version at 100% (the script writes the JSON, so nothing is typed into PowerShell).
   Add `--force` if a secret changed since that version (it passes
   `--bypass-deployment-checks`), only after checking the old version works with today's secrets.

3. Check: `npm run release -- status` shows that version at 100%, and `npm run smoke:production`
   passes.
4. Fix the bug in a new commit; it goes through the whole pipeline again.
5. Write it in NOTES.md: the version ids, why, and what you saw.

**Don't roll back to a version older than `c74736b9`.** Older versions have no `AUTH_KEY_TABLE`
and read the shared `jwks` table. For production that is its own table, but a staging rollback
that far would put staging back on production's key, and staging sign-in would fail again
(NOTES.md, the signing-key decision).

Staging rolls back the same way, by hand in the dashboard (**Deployments**, **Rollback**), or by
redeploying a good commit.

## Secrets

Each environment has its own `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET`, made by the first
deploy and never shown. CI never creates, reads or rotates them. To rotate one, run
`npx cf workers secrets update <NAME> --worker <Worker>` in your own terminal. Setting a secret
creates and deploys a new version at once. Rotating `BETTER_AUTH_SECRET` signs everyone out and
makes that environment's stored signing key unreadable (its private part is encrypted with the
secret), so plan it as its own change; rotating `CONFIRMATION_SECRET` cancels confirmations in
flight (SECURITY.md).

CI needs only two repository secrets, the same ones step 18 uses: `CLOUDFLARE_API_TOKEN`
(Workers Scripts Edit on the account; no D1 permission, as CI runs no migration) and
`CLOUDFLARE_ACCOUNT_ID`, plus the GitHub environments `staging` (no rules) and `production`
(you as required reviewer).
