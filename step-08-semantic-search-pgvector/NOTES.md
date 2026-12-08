Live `/mcp` URL: https://learn-mcp-step-08.mtalha-dev.workers.dev/mcp (deployed 2026-12-08, version 4ab34e6c)

# Step 08 notes

Project defence: https://drive.google.com/file/d/1mTQPqHapUZ0hfVBsMhDNN2-YDAij0WXZ/view?usp=sharing

## What this step adds

- **pgvector on Neon** (`db/migrations/0008_search_by_meaning.sql`): `policy_documents` and `policy_passages` (one row per rule, with its line number and a 1,024-number `bge-m3` embedding), plus `products.description` and `products.description_embedding`. Both new tables are under forced row-level security in the shared and the dedicated database. `0009_vector_indexes.sql` adds HNSW indexes (`vector_cosine_ops`). `0010_vector_function_grants.sql` lets `stockroom_app` run pgvector's functions (see Security).
- **An embedder** (`src/embeddings.ts`): Workers AI `@cf/baai/bge-m3` through the `AI` binding in the Worker, the same model through the REST API in the scripts, and a deterministic test embedder (`EMBEDDER=test`) for `npm test` and CI. Each vector is checked for count, length 1,024 and finite numbers before it reaches the database.
- **Three tools** (`src/search-tools.ts`):
  - `search_sales_policy` (read-only) returns up to three rules, each cited as `(document, line N)` in the text as well as the structured result, or abstains when nothing reaches the threshold.
  - `find_products` (read-only) finds products by what the customer needs, or abstains.
  - `add_policy_document` (admin only) replaces a policy document and its passages in one transaction.
- **Sample policies** for two companies (`policies/chenab`, `policies/potohar`), worded differently so a passage's text says whose rule it is. Chenab lets reps give 15 percent and a new customer's first order at most 10 percent; Potohar caps reps at 10 percent and gives new customers no discount.
- **`npm run embed`**: loads a policy set into a company and embeds its product descriptions, as the owner role with the company set, so RLS's `WITH CHECK` still applies.
- **A retrieval question set** (`evals/retrieval.json`, 12 questions: 10 with a known answer, 2 off-topic) and `npm run eval:retrieval`, checked in CI by `.github/workflows/step-08-retrieval.yml`.

## Retrieval results and the threshold

The eval loads both companies into a throwaway database, searches every question as the `stockroom_app` role with the company set (as the server does), and fails if any search returns the other company's rule.

| Embedder | Found in the top three | Correct abstentions | Threshold |
| --- | --- | --- | --- |
| Workers AI `bge-m3` (real model, 2026-12-08) | **10 of 10** | **2 of 2** | **0.50** (my choice) |
| Test embedder (CI baseline) | 6 of 10 | 2 of 2 | 0.30 |

- Real-model sweep: 10/10 found and 2/2 abstained at every threshold from 0.45 to 0.55; 9/10 at 0.60; 7/10 at 0.65. The off-topic questions scored at most 0.448 and the weakest correct rule 0.567, so 0.50 leaves room on both sides.
- `find_products` uses 0.55 with the real model: unrelated requests peaked at 0.496 ("car engine oil" against mustard oil) and the weakest right product scored 0.595 ("something to make dal with", red lentils), measured with a one-off script against the 13 demo descriptions.
- `evals/baseline.json` holds the floors: CI fails if the test embedder drops below 6 and 2, and a `--check` run with the real model fails below 10 and 2.

## Decisions

- **One passage per rule line.** Policies are short numbered rules, so a line is a natural, citable chunk. Headings are skipped, and the title is embedded with each rule ("Discount policy: 3. …") but only the rule is stored and shown.
- **Cite or abstain.** The tool never returns a passage below the threshold. When it abstains, its text says the policies don't cover the question and tells the model not to guess.
- **The test embedder for tests and CI.** It hashes words and trigrams into 1,024 numbers, so the tests are deterministic, free and need no Cloudflare token, and retrieval quality is measured separately with the real model.
- **CI runs without Neon.** The workflow starts a throwaway `pgvector/pgvector:pg17` service container, sets `TEST_DATABASE_URL` to it, runs `npm ci`, `npm run typecheck` and `npm run eval:retrieval -- --check`. It needs no secrets.
- **Search by meaning only, no hybrid keyword search.** No eval question needed an exact product code or SKU, so keyword search adds nothing yet; see Known limits.
- **HNSW now, though the planner doesn't use it yet** (see EXPLAIN below), so search stays fast once a company has thousands of passages.

## EXPLAIN

Run on `step-08-dev` inside a transaction that was rolled back, with Chenab's 15 passages loaded for one company (pgvector 0.8.7):

```
Limit  (actual rows=3)
  ->  Sort  (Sort Key: (embedding <=> '[...]'::vector), document_id, line; top-N heapsort)
        ->  Bitmap Heap Scan on policy_passages p  (actual rows=15)
              Recheck Cond: (org_id = 'explain-demo'::text)
              ->  Bitmap Index Scan on policy_passages_pkey
                    Index Cond: (org_id = 'explain-demo'::text)
```

Postgres first narrows to the company with the primary key (`org_id` is its first column), then sorts that company's few passages by exact distance. That is cheaper than the HNSW index at this size, and exact, so no answer is lost to approximation. Even with sequential and bitmap scans turned off, it still picks the primary key over HNSW. HNSW pays off once one company has thousands of passages.

## Cost estimate

- Workers AI prices `bge-m3` at about $0.012 per million input tokens (1,075 Neurons per million), and the free allocation is 10,000 Neurons a day ([pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)).
- One search embeds a question of about 25 tokens, so the free allocation covers roughly 370,000 searches a day.
- Loading a company's 15 rules and 13 products is under 1,000 tokens. Re-embedding 10,000 passages of 40 tokens each costs about half a cent.
- Storage: one 1,024-number vector is about 4 KB, so 10,000 passages are about 40 MB plus the index, inside Neon's free plan.
- This step adds no paid Cloudflare product, and Neon cost is unchanged (three more branches, 9 of 10).

## Neon and Cloudflare resources for this step

- Neon branches: `step-08` (from `step-07`, production), `step-08-dev` and `step-08-test` (both from `step-08`). Migrations 0008 and 0009 were applied to `neondb` and `stockroom_enterprise_1` on `step-08` and `step-08-dev`.
- D1 `learn-mcp-step-08-auth` (`e351cc43-b068-4693-8b71-8f390e83b689`), KV `learn-mcp-step-08-cache` (`3d77fe94f54a40a18fb040232220d1c4`), Hyperdrive `learn-mcp-step-08` (`18265c75dc2648c49ea7a72185a852af`) and `learn-mcp-step-08-dedicated-1` (`fa035a771d6a47efbb12ee6786dff4f3`), both with caching off and user `stockroom_app`.
- Workers AI token for the scripts: account-scoped, Workers AI Read and Edit only, in the git-ignored `.env`.

## Testing

- 2026-12-08: `npm run typecheck` clean. `npm test` ran 14 files with 259 tests, all passed (about 16 minutes against throwaway shared and dedicated databases on `step-08-test`). That includes the step 07 cross-tenant suite and the new step 8 suites:
  - `test/embeddings.test.ts`: vector checks, the test embedder, the splitter's limits.
  - `test/search-tools.test.ts`: citations, abstaining, admin-only writes, replacing a document, the limits, wrong-dimension vectors refused.
  - `test/tenancy/policy-search.test.ts`: cross-company search on the shared and the dedicated database.
- `npm run eval:retrieval -- --check` (test embedder) passed at the baseline. `npm run eval:retrieval -- --embedder workers-ai` scored 10 of 10 and 2 of 2. Neither eval returned another company's rule.
- After deploying: a request to `/mcp` with no token gets `401` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`. Both `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server/api/auth` return `200`.

## Live testing

Verified by hand on the deployed server (2026-12-08), after `npm run tenant:tier`, `npm run neon:seed:step08` and `npm run embed` for each company:

- **Account A, Chenab, shared tier (Claude).**
  - "Can I give a brand new customer 15% off their first order?" gave "at most 10 percent", cited (discounts, line 4).
  - "What does our sales policy say about delivering on Sundays?" abstained.
  - "Something to make dal with" found Red Lentils 1kg.
- **Account B, Potohar, enterprise tier on `stockroom_enterprise_1` (ChatGPT).** `whoami` showed the enterprise tier.
  - The same 15% question gave "no discount for new customers", cited (discounts, line 3).
  - The work-from-home question abstained.
  - "Something to clean greasy pans" found Dishwashing Liquid 1L.
- **The same question, each company's own rule.** Each company got only its own rule, never the other's: Chenab's 10 percent cap for A and Potohar's no-discount rule for B, served from B's dedicated database.

Screenshots:

| File | What it shows |
| --- | --- |
| `claude.png` | Claude: the cited answer and the abstention |
| `claude-2.png` | Claude: the product search |
| `chatgpt.png` | ChatGPT: the cited answer and the abstention |
| `chatgpt-2.png` | ChatGPT: the product search |

**How to read "line N".** It counts the lines of the policy file, so line 1 is the `# Title` heading and the rules start on line 2. Chenab's rule "3. A new customer's first order …" is therefore cited as line 4, and Potohar's rule "2. New customers get no discount …" as line 3. The citation points at the exact line someone opening the document would find, even if headings or blank lines sit between rules.

## Security

- Passages and embeddings carry `org_id` and sit under **forced** RLS (`USING` and `WITH CHECK` on `app.tenant_id`) in every tenant database, reached only as `stockroom_app` (no `BYPASSRLS`) through `TenantData`. Every query also filters on `org_id`.
- No tool takes a company or user ID. The company comes from the verified token; an extra `org_id` argument is ignored (tested).
- The cross-company tests use content only one company has (Chenab's 15 percent rule against Potohar's "no discount for new customers", and per-company marker rules), so a match can't be a coincidence.
- `add_policy_document` is admin only, checked against the role read on this request. Its input is bounded (12,000 characters, 60 rules, 600 characters a rule), and nothing is stored when a check fails.
- Policy text is data, not instructions: the tool returns it as quoted rules with citations, and the description tells the model to answer only from them.
- **Function privileges (found by CI, fixed in 0010).** The first CI run failed with "permission denied for function cosine_distance" when the eval searched as `stockroom_app`.
  - The cause: 0006 runs `ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`. Default privileges belong to the role that ran that statement and apply to functions it creates later. CI's migrations run as `postgres`, so 0008's `CREATE EXTENSION vector` made every pgvector function without EXECUTE for PUBLIC.
  - Why Neon didn't fail: there the extension's functions belong to Neon's `cloud_admin` role, with the default ACL (PUBLIC may execute), and the only default-privilege rule is `neondb_owner`'s. I checked this on `step-08-dev`.
  - The fix, in a new migration rather than an edit to 0008: grant EXECUTE to `stockroom_app` only on functions that belong to the `vector` extension (found through `pg_depend`), skipping any it can already run, so on Neon it grants nothing. `copy_demo_sales` and every other function of ours stay revoked.
  - `test/schema.test.ts` checks it in the shared and the dedicated database: a `<=>` search runs as `stockroom_app`, every pgvector function is executable, `copy_demo_sales` still fails with `42501`, and no non-extension function in public or staging is executable by the connector.
  - Applied to `step-08` and `step-08-dev` on 2026-12-08. Nothing in `src/` changed, so there was no redeploy.
- Secrets: the Workers AI token and every connection string live only in the git-ignored `.env` and `.dev.vars`, and in Hyperdrive. The deployed `BETTER_AUTH_SECRET` was generated and piped into `wrangler secret put` without being printed.

## Known limits

- **The thresholds were tuned on the same 12-question set they are measured on**, so 10 of 10 is an optimistic score. A fresh, held-out set of questions would give an honest one.
- The question set is small (12 questions, two companies), and the product threshold was checked on only 10 requests.
- Search by meaning can miss exact codes (an SKU or invoice number); hybrid keyword search would fix that if Stockroom needs it.
- The HNSW index isn't used at this size. With many companies sharing one large table, HNSW filtering by company could return fewer than three rows. pgvector 0.8's iterative index scans (`hnsw.iterative_scan`) are the fix when that day comes.
- Changing the embedding model means re-embedding everything; vectors from different models can't be compared.
- Product embeddings are made by `npm run embed`, not when a product changes, so a new or edited product isn't found until the next run.
- **Neon hid a privilege bug.** Neon always installs extensions as its own role, so the `npm test` suites on Neon can't reproduce the CI failure above; only CI's plain Postgres does. The schema tests would still catch a missing grant if the extension were ever installed as our own role, and CI is the real check. A new extension added later will need the same treatment.
- See `TENANCY.md` for the tenancy limits carried over from step 7.

## Reflection

**What I learned.** Search by meaning is only trustworthy when it can say "I don't know". So the tool returns a rule with its document and line, or abstains below a threshold I chose from measured scores, not from a guess. The embeddings live in the same Neon tables under the same forced row-level security, so a company's search can only ever see its own rules.

**What was hard and how I got past it.** I had to pick the threshold and prove isolation without fooling myself. I ran the 12-question set with the real model and swept thresholds: off-topic questions scored at most 0.448 and the weakest right rule 0.567, so I picked 0.50 instead of the first guess of 0.55. I proved isolation with rules only one company has (Chenab's 10 percent cap against Potohar's "no discount"), so a right answer couldn't be a lucky match. I also know my 10 of 10 is optimistic, because I tuned on the same questions I measured with.

**What I will learn next on my own.** How to measure retrieval honestly: I'll write a second, held-out question set the threshold never saw. I'll also read pgvector's docs on HNSW filtering and iterative index scans, to understand when the index starts to matter for a table shared by many companies.
