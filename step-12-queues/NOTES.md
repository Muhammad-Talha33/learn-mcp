Live `/mcp` URL: https://learn-mcp-step-12.mtalha-dev.workers.dev/mcp

# Step 12 notes: background bulk imports with Queues

Deployed 2026-12-09 as `learn-mcp-step-12` (version dad475fc), with the queue producer and both
consumers attached. Smoke checks: `/mcp` without a token answers 401, and both OAuth discovery
documents answer 200.

## What I built

- **`bulk_import_orders`** (admins only). It takes CSV text with the columns `order_ref`,
  `order_date`, `customer_email`, `product`, `quantity` and an optional `unit_price`. The
  columns can come in any order, and there is no company column.
  - It checks the file's shape at once: size, header, row count, field length, at most 25
    lines per order. A bad file is refused before anything is recorded.
  - It records the import in Neon (`order_imports`), cuts the rows into batches of about
    50 (never splitting an order), wraps each batch in the tenant envelope
    `{ orgId, userId, requestId }` and sends them to the queue.
  - It returns an import ID such as `IMP-7KQ2M9XA` straight away.
- **`get_import_status`** (read-only). Given an ID, it shows the status, the counts
  (imported, failed, pending), up to 20 failed rows with their CSV line numbers and reasons,
  and failures counted by reason code. Without an ID, it lists the caller's latest 5 imports.
- **Queue consumer** (`src/import-consumer.ts`, the Worker's `queue()` handler), for each
  message:
  1. Validates the message with a strict Zod schema.
  2. Re-checks in D1 that the person who started the import is still an admin of that
     company.
  3. Writes through the tenant router: the envelope's company, its own database, row-level
     security on, in one transaction that locks the import row.
  4. Validates each row and writes each order and its rows' outcomes in one savepoint.
  5. Marks the import finished when every row has an outcome.
- **Dead-letter consumer.** A batch that failed every retry has its unrecorded rows marked
  failed (`server_retries_exhausted`), so the import still finishes. Rows it had already
  imported keep their outcome.
- **Migration `0012_order_imports.sql`:** `order_imports` and `order_import_rows`, both with
  `org_id` in the primary key, row-level security forced (`USING` and `WITH CHECK`), and no
  `DELETE` or `TRUNCATE` for `stockroom_app`.
- **Queues:** `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq`,
  both produced and consumed by the same Worker that serves `/mcp`.

## Decisions

- **Idempotency key: import ID plus CSV row number.** `order_import_rows` has the primary
  key `(org_id, import_id, row_number)`, and outcomes are inserted with
  `ON CONFLICT DO NOTHING`. Before writing, the consumer skips rows that already have an
  outcome. An order and its rows' outcomes are saved in the same savepoint, so a crash leaves
  both or neither, and a redelivered message can never write an order twice. As a second
  guard, `order_ref` is unique per company: an import never changes an existing order, and a
  row for one fails as `order_exists`.
- **A row lock decides "finished" once.** Batches of one import can run at the same time
  (`max_concurrency` 2). Each batch locks its import row with `SELECT ... FOR UPDATE`, so only
  one of them sees the last outcome and marks the import finished.
- **Authority is checked per batch, not at the start.** The consumer re-reads the person's
  membership and role in D1 right before each batch. If they were removed or are no longer an
  admin, the import is stopped as `refused` with a reason, nothing more is written, and orders
  already written stay. A later retry or a re-promotion doesn't restart it, because only an
  import that is `in_progress` is written to. A stopped import must be started again on
  purpose.
- **Admins only.** Importing hundreds of orders is a bigger act than `create_order`, so
  members are refused. This also makes the demotion test meaningful.
- **An order's lines travel together.** Batches never split an order, so each order is
  written in one transaction. An order with one bad line fails whole: the bad line gets the
  reason, and the others get `order_has_bad_row`. Half an order is worse than none.
- **Rows are judged one by one in the consumer, not by the tool.** The tool refuses only
  problems with the whole file, so one bad row never blocks the other 999. The reason codes
  are `invalid_row`, `order_has_bad_row`, `order_mismatch`, `unknown_customer`,
  `unknown_product`, `order_exists`, `order_rejected`, `server_retries_exhausted` and
  `not_queued`.
- **Customers and products must already exist.** An import adds orders only, never a
  customer or a product, so a typo can't create a duplicate customer. The status report names
  the unknown email or product so the user can fix it.
- **`unit_price` is optional.** An empty cell uses the product's list price. A given price
  must have at most 2 decimals.
- **Retries.** An error from the database or D1 retries only that message, after 10, 20, 40
  ... seconds (at most 2 minutes). After 3 retries the message goes to the dead-letter queue.
  A message that doesn't fit the schema is acknowledged and logged, because a retry can't fix
  it.
- **Queue settings** (`wrangler.jsonc`): batches of up to 5 messages, a 5-second batch
  timeout, `max_retries` 3, `max_concurrency` 2 so a big import doesn't use up the Neon
  connections. The free plan allows 10,000 queue operations a day (about 3 per message) and
  keeps messages for 24 hours, so a 1,000-row import (20 messages) costs about 60 operations.
- **Sending.** `sendBatch` in chunks of 10 messages. If the queue refuses the first chunk,
  the import is marked `failed` and nothing was sent. If it refuses a later chunk, the unsent
  rows are recorded as failed (`not_queued`), so the import still finishes and says which
  rows to send again.

## Testing

`npm run typecheck` passes, and `npm test` passes: 23 files, 395 tests (step 11 had 350), on
the `step-12-test` Neon branch, including the step 07 cross-tenant suite, step 08 search
isolation, step 09 widgets, step 10 skills and step 11 Durable Object tests. New tests in
`test/queues/`:

- `csv-and-plan.test.ts` covers:
  - CSV parsing: quotes, escaped quotes, line breaks inside quotes, BOM, line numbers.
  - Every header and size refusal.
  - Batches of about 50 that never split an order and cover every row once.
  - The envelope on every message.
- `consumer.test.ts` calls the Worker's own `queue()` handler with `createMessageBatch` and
  `getQueueResult`:
  - Prices per line.
  - Duplicate delivery, in the same batch, as a retry and after the import finished.
  - Every failure code.
  - **Removal and demotion mid-import:** batch 1 written, batch 2 refused, the import
    `refused` with its reason, and no restart after re-promotion.
  - Cross-tenant envelopes, another person's import, and the enterprise company written only
    to `DEDICATED_DB_1`.
  - A missing database binding retried with a growing delay while the good message in the
    same batch is acknowledged.
  - Messages that don't fit acknowledged and not written.
  - The dead-letter consumer, and repeating it.
- `import-tools.test.ts` goes through `/mcp` with real tokens:
  - Annotations, and that only `csv` and `import_id` are inputs.
  - Smuggled `org_id`, `orgId` and `userId` refused.
  - Members refused.
  - Bad files record nothing.
  - **End to end through the real local queue:** 121 rows in 3 batches, finished with 120
    imported and 1 `unknown_customer`. The same file again imports nothing (`order_exists`).
  - `get_import_status` says "not found" to another admin and to another company.
- The data matrix, schema test, query check and rate-limit test include the new tables and
  tools.

CI: `.github/workflows/step-12-ci.yml` runs the builds, typecheck, retrieval eval, the queue
tests and the data matrix against a pgvector Postgres container, with no secrets.

## Live testing

- **Claude (claude.ai, company A Chenab, shared tier):**
  - `bulk_import_orders` with the `CHN-IMP` CSV returned `IMP-SBD7BEU6`.
  - `get_import_status` showed finished, 4 imported and 5 failed, each with its reason: unknown
    customer, unknown product, quantity 0, another line of the same order bad, and a future date.
  - `CHN-IMP-001` showed two lines, with Green Tea at 540 (the price from the file).
- **ChatGPT (company B Potohar, enterprise tier, `DEDICATED_DB_1`):**
  - ChatGPT asked for confirmation before importing.
  - The first import, `IMP-A6X8MY6Z`, failed all 9 rows as "customer not found", because company
    B's dedicated database hadn't been seeded yet. It still finished cleanly, with every row's
    reason.
  - After seeding, `IMP-D8RGSC6K` finished with 4 imported and 5 failed, for the same reasons as in
    Claude. `POT-IMP-005` shows the whole-order rule: one bad line blocks the order.
- **Isolation:**
  - In ChatGPT, `IMP-SBD7BEU6` and `CHN-IMP-001` were both "not found", and its import list
    showed only its own two imports.
  - In Claude, `IMP-D8RGSC6K` and `POT-IMP-001` were both "not found".
  - Each company's order refs and import IDs exist only in that company, so "not found" can't be
    a coincidence.
- **Screenshots:** `claude.png`, `claude-1.1.png`, `claude-1.2.png`, `claude-2.png` (isolation),
  `chatgpt.png`, `chatgpt-1.1.png`, `chatgpt-1.2.png`, `chatgpt-2.png` (isolation).

## Security

- The company and user come only from the verified token on the tool call, and only from the
  envelope in the consumer. The CSV has no company column, and every schema (tool input,
  message, row) is strict, so an extra `org_id` is refused.
- The consumer trusts no rights from the time of the call: it re-checks membership and role
  before each batch. The import must belong to the envelope's company **and** user, so a
  forged or misrouted envelope writes nothing and stops nothing in another company.
- Both new tables are under forced row-level security in the shared and dedicated databases,
  and every query also filters on `org_id = $1`.
- Values from the file are quoted in failure reasons, and the `get_import_status`
  description tells the model to treat them as data, not instructions (a CSV is untrusted
  input).
- Size limits stop one call from flooding the queue or the context: 100,000 characters,
  1,000 rows, 200 characters a field, 25 lines an order. `bulk_import_orders` also counts
  against the 20-writes-a-minute limit from step 11.
- Logs carry the company, request ID, import ID, batch number and counts, never row
  contents.

## Known limits

- The CSV travels inside the tool call, through the model's context, so it is capped at
  100,000 characters and 1,000 rows (see File Uploads below).
- Customers and products must already exist, and an existing `order_ref` is never updated.
- A refused or failed import isn't resumed. The user starts a new one with the rows still
  pending, and rows already imported then fail as `order_exists`, which is safe.
- Imports are kept, with no cleanup job yet. Status is visible only to the person who
  started the import, not to the other admins of the company.
- `max_retries` 3 with backoff means a Neon outage longer than about 2 minutes sends batches
  to the dead-letter queue, and those rows must be imported again.

## File Uploads

Today the CSV is text inside the tool call, so it passes through the model, costs context and
is capped at 100,000 characters. With MCP's File Uploads extension (an experimental draft)
the tool would change like this:

1. A new `start_order_import` tool (admins only) creates the import row and a pre-signed R2
   `PUT` URL for the key `org:<orgId>:imports:<importId>.csv`. The key is built with the
   tenant helper from the verified token, never from input. The URL expires in a few minutes
   and has a size limit (for example 10 MB). The client uploads the file straight to R2, so
   the bytes never pass through the model.
2. `bulk_import_orders` takes only the `import_id`. It checks that the import belongs to the
   caller's company and user, and that the object exists under that company's prefix. It then
   sends one small message per chunk with the R2 key and a row range, instead of the rows.
3. The consumer reads its range from R2 (the key's `org:<orgId>:` prefix must match the
   envelope), and everything else stays the same: re-checking rights, row-number idempotency,
   the dead-letter queue.
4. The row limit can grow to tens of thousands, because the queue messages stay small. An R2
   lifecycle rule deletes the uploads after, say, 7 days.

Until clients support uploads, the text path stays as the fallback.

## Resources

All new for this step, none shared with step 11: D1 `learn-mcp-step-12-auth`, KV
`learn-mcp-step-12-cache`, Hyperdrive `learn-mcp-step-12` and `learn-mcp-step-12-dedicated-1`
(query caching off), the queues `learn-mcp-step-12-order-imports` and
`learn-mcp-step-12-order-imports-dlq`, and the Neon branches `step-12` and `step-12-test` (no `step-12-dev`:
the Neon free plan allows 10 branches, so local work uses the test branch). For room I deleted `learn-mcp-step-07-dedicated-1` and `learn-mcp-step-08-dedicated-1` to free 2 of the
10 Hyperdrive configs the free plan allows (both can be recreated from their branches).
Ids: D1 `73a67b2e-0240-486d-8a11-4cc26d37cbfe`, KV `f9f7899999544e71a49c62470f695d6f`, Hyperdrive
`da41b2ea2eb44859945b4606975e6688` and `714f93706d484f24b39a04b8a7d090eb`.

## Where to see the queues

Cloudflare dashboard → **Storage & Databases → Queues** → `learn-mcp-step-12-order-imports`.
It shows the messages waiting, the consumer (this Worker), and its settings. The `-dlq` queue
shows any batch that failed every retry. The consumer's log lines
(`import_batch_written`, `import_refused`, `import_dead_letter`) are under **Workers & Pages →
`learn-mcp-step-12` → Logs**.

## Reflection

- **What I learned:** a queue lets a tool return an import ID straight away while a background consumer does the slow work, and because messages can arrive more than once, every write is keyed by import ID and row number so a retry never makes a duplicate.
- **What was hard and how I got past it:** my first ChatGPT import failed every row as "customer not found"; I found that company B's own database had never been seeded, ran the seed, and the next import gave the expected 4 imported and 5 failed.
- **What I will learn next on my own:** how Cloudflare Workflows run one long job as ordered steps with waits and retries (step 13).
