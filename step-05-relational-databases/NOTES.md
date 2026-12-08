# Step 05 notes: Relational databases and normal forms with Neon

**Live MCP URL:** https://learn-mcp-step-05.mtalha-dev.workers.dev/mcp

The step 4 server, now backed by Neon Postgres. Sign-in stays in D1 (`learn-mcp-step-05-auth`). The KV notes tools, `note://` resources and `summarize_notes` prompt from steps 2 to 4 are gone, along with the KV binding. In their place, the sales data lives in Neon, and three read-only tools sit on top of it: `describe_schema`, `answer_business_question` and `compare_designs`.

## Decisions

- **Neon branches.** `step-05` is this step's own branch, and the deployed server reads it. `dev` (made from `step-05`) is for trying migrations. `step-05-test` is for tests, and every test run creates and drops its own database on it. Step 6 will branch from `step-05`, so a later migration can never break this step while it is graded.
- **Driver: node-postgres (`pg` 8.23.1).** Neon recommends it for Workers, and step 6 keeps it when Hyperdrive arrives. Each tool call opens one connection and closes it when it's done. A Worker must not keep a connection between requests. Every `Client` has an `error` listener, so a dropped connection is logged instead of crashing the request.
- **Connection strings.** In production the connection string is the `DATABASE_URL` Wrangler secret. Locally, the pooled strings live in the git-ignored `.dev.vars`: `DATABASE_URL` for the dev branch, `TEST_DATABASE_URL` for the test branch, and `STEP05_DATABASE_URL` for the step-05 branch, which only the migration and seed scripts use. No connection string appears in git, in logs or in a tool result.
- **A migration runner that lives in this project** ([scripts/migrations.ts](scripts/migrations.ts)). It's about 100 lines, with no extra package, so every line can be read. It applies the numbered files in `db/migrations/` in order, one transaction per file. It records each file with a SHA-256 checksum in `schema_migrations`, and it refuses a file that changed after it ran: the fix for an applied migration is a new migration. A transaction-level advisory lock stops two runs from applying the same file, and it works through Neon's pooled (PgBouncer) connection. The runner runs in Node (`node scripts/migrate.ts`, since Node 24 runs TypeScript directly), never in the Worker: the Worker only reads.
- **Tests use a real database, not a mock.** A mock can't catch a wrong SQL statement. `vitest.config.ts` creates `test_run_<time>_<random>` on the `step-05-test` branch, applies every migration, and hands its URL to the Worker under test. `test/global-setup.ts` drops it at the end, and the next run clears any database a crashed run left behind once it's more than an hour old. There was no local Postgres or Docker, so a Neon branch was the simpler choice.
- **Read-only by construction.** Every tool query runs inside `BEGIN READ ONLY` with a 5-second `statement_timeout` ([src/db.ts](src/db.ts)), so even a bug in a tool's SQL can't change data or run forever.
- **Fixed SQL behind every tool.** The model picks a question or comparison from an enum. It never sends SQL, a table name, a column name or a company id.
- **Sample data.** [scripts/generate-flat-sales.ts](scripts/generate-flat-sales.ts) writes `0001_flat_sales.sql` with a fixed seed: a year (December 2025 to November 2026) of 138 orders and 264 spreadsheet rows for 12 shops in Pakistan, in PKR. The flaws are planted on purpose so each anomaly has something to show (see below). The data belongs to a demo company, `demo-stockroom`, that no person is a member of. `npm run neon:seed:dev -- <orgId>` (or `neon:seed:step05`) copies it into a real company through the `copy_demo_sales` function.
- **Kept from step 4:** the compatibility date 2026-12-04, because the pinned Wrangler 4.169.1 runtime supports no later date. Also unchanged are email and password sign-in, the exact CIMD allowlist (Claude's and ChatGPT's client ids, which are the same for every host), admin and member roles, and `BETTER_AUTH_URL` as a var, now pointing at `learn-mcp-step-05`.

## Tables, rows and keys, using what we built

- A **table** holds one kind of thing, and a **row** is one of those things. `customers` has one row per shop that buys from the company, and `orders` has one row per order.
- A **primary key** is the column, or set of columns, that identifies exactly one row. Here every primary key starts with the company: `customers` is keyed by `(org_id, customer_id)`, and `order_items` is keyed by `(org_id, order_id, product_id)`, because an order has at most one line per product.
- A **foreign key** is a column, or set of columns, that must match a primary key in another table. `orders (org_id, customer_id)` points at `customers (org_id, customer_id)`. Because `org_id` is part of every foreign key, an order can only ever point at a customer of the same company. The database refuses anything else (`test/schema.test.ts` proves it).
- **Natural keys stay unique.** A customer's email, a product's name and an order's reference are `UNIQUE (org_id, …)`, so the same email can belong to customers of two different companies, but never twice in one company.

## The flat spreadsheet and its anomalies (prompt 4)

`staging.flat_sales` is the spreadsheet as it arrives. It has one row per order line, and every row repeats the order's date, the customer's name, email and city, and the product's name, category, the category's tax rate and the price. Prices and quantities are text, and four orders squeeze several products into one cell (`Basmati Rice 5kg; Mustard Oil 1L`).

Every query below ran on the `dev` branch on 2026-12-08, against the demo company's rows. In total there are 264 spreadsheet rows for 138 orders.

**Update anomaly.** The customer's city is copied onto every row, so a change has to be made on every one of them, and any row that is missed contradicts the rest.

```sql
SELECT customer_name, customer_city, count(*) AS rows, min(order_date) AS first, max(order_date) AS last
FROM staging.flat_sales
WHERE org_id = 'demo-stockroom' AND customer_name IN ('Karachi Foods', 'Ayesha Traders')
GROUP BY customer_name, customer_city
ORDER BY customer_name, first;
```

| customer_name | customer_city | rows | first | last |
| --- | --- | --- | --- | --- |
| Ayesha Traders | Lahore | 19 | 2025-12-03 | 2026-09-02 |
| Ayesha Traders | Islamabad | 8 | 2026-06-17 | 2026-11-01 |
| Karachi Foods | Karachi | 50 | 2025-12-16 | 2026-11-14 |
| Karachi Foods | Hyderabad | 7 | 2026-02-01 | 2026-04-24 |

Ayesha Traders moved to Islamabad in June, but rows copied from older orders still said Lahore in August and September. Karachi Foods has seven rows typed as Hyderabad. To correct Karachi Foods' city you'd have to update all 57 of its rows (`SELECT count(*) FROM staging.flat_sales WHERE customer_email = 'orders@karachifoods.example'`), and nothing stops the next new row from being wrong again.

**Insert anomaly.** A fact can't be recorded until some other fact exists. Stockroom's client wants to list Olive Oil 500ml before anyone buys it, but every spreadsheet row is a sale, so the product has nowhere to go:

```sql
SELECT count(*) FROM staging.flat_sales WHERE product_name = 'Olive Oil 500ml';  -- 0
```

The only way to add it would be a fake sale with a made-up customer, order and quantity.

**Delete anomaly.** Deleting one fact deletes others you meant to keep. Saffron is sold once, on order SO-1138, to Sialkot Supplies, who order only once, and it's the only product in the Spices category:

```sql
SELECT order_ref, customer_name, product_name, category, category_tax_rate
FROM staging.flat_sales
WHERE org_id = 'demo-stockroom' AND (category = 'Spices' OR customer_name = 'Sialkot Supplies');
-- one row: SO-1138, Sialkot Supplies, Saffron 1g, Spices, 0.180

BEGIN;
DELETE FROM staging.flat_sales WHERE org_id = 'demo-stockroom' AND order_ref = 'SO-1138';
SELECT (SELECT count(*) FROM staging.flat_sales WHERE category LIKE '%Spices%') AS spices_rows,
       (SELECT count(*) FROM staging.flat_sales WHERE customer_name = 'Sialkot Supplies') AS sialkot_rows;
-- 0 and 0: the customer, the product, the Spices category and its 18% tax rate are all gone
ROLLBACK;
```

Cancelling one order made the database forget a customer, a product and a whole category. The `ROLLBACK` put the row back.

**And a 1NF problem on top.** Four rows hold several products in one cell:

| order_ref | product_name | unit_price | quantity |
| --- | --- | --- | --- |
| SO-1004 | Dishwashing Liquid 1L; UHT Milk 1L | 480.00; 290.00 | 6; 7 |
| SO-1040 | Laundry Powder 2kg; Sunflower Cooking Oil 5L; Red Lentils 1kg | 980.00; 3200.00; 420.00 | 2; 11; 12 |
| SO-1082 | Cheddar Cheese 200g; Red Lentils 1kg | 750.00; 420.00 | 2; 11 |
| SO-1118 | Cheddar Cheese 200g; UHT Milk 1L | 750.00; 290.00 | 3; 8 |

`SELECT sum(unit_price::numeric * quantity::numeric) FROM staging.flat_sales` fails with `invalid input syntax for type numeric: "480.00; 290.00"`, so the spreadsheet can't even answer "what was our revenue?".

After normalization the demo company has 6 categories, 12 customers, 14 products (13 sold, plus Olive Oil), 138 orders and 269 order lines (264 rows, with the four squeezed rows split into nine lines). Its revenue is 2,200,140.00 PKR, and `test/schema.test.ts` checks that figure against the spreadsheet worked out by hand.

## Normalizing, one form at a time (prompt 5)

### First normal form (1NF): one value per cell ([0002](db/migrations/0002_first_normal_form.sql))

- **Rule:** every cell holds one value, and there are no repeating groups.
- **What breaks it:** on the rows that list several products, `product_name`, `category`, `category_tax_rate`, `unit_price` and `quantity` each hold a list. SQL can't sum `2450.00; 690.00`. The columns are also text, so nothing stops `twelve` landing in `quantity`.
- **Fix:** `staging.order_lines_1nf`, made by `unnest(...) WITH ORDINALITY` over the five lists together, so one squeezed row becomes one row per product. Prices are `numeric(10,2)` and quantities are `integer`. The key is `(org_id, order_ref, product_name)`.

### Second normal form (2NF): depend on the whole key ([0003](db/migrations/0003_second_normal_form.sql))

- **Rule:** with a composite key, every non-key column depends on the whole key, not just part of it.
- **What breaks it:** `order_date` and the customer's columns depend only on `(org_id, order_ref)`, the order. `category` and `category_tax_rate` depend only on `(org_id, product_name)`, the product. Only `quantity` and `unit_price` depend on the whole key.
- **Fix:** split into `staging.orders_2nf` (one row per order), `staging.products_2nf` (one row per product, with `list_price` taken from its latest sale) and `staging.order_lines_2nf` (quantity and unit price only). The 1NF table is dropped.

### Third normal form (3NF): nothing but the key ([0004](db/migrations/0004_third_normal_form.sql))

- **Rule:** no non-key column depends on another non-key column.
- **What breaks it:** in `orders_2nf`, `customer_name` and `customer_city` depend on `customer_email`, not on the order. That's how the spreadsheet could put Karachi Foods in two cities. In `products_2nf`, `category_tax_rate` depends on `category`, not on the product.
- **Fix:** `customers` and `categories` become tables of their own. The final tables are `categories`, `customers`, `products`, `orders` and `order_items`, each with `org_id` in every key, plus NOT NULL, CHECK and UNIQUE constraints. The 2NF tables are dropped. `staging.flat_sales` stays, so `compare_designs` can show what the flat design got wrong.
- **Choices made while moving the data:** a customer whose rows disagree keeps the city of their latest order, so Karachi Foods is in Karachi and Ayesha Traders, who moved, is in Islamabad. A category's tax rate is its most common one. After the move, the demo company gets `Olive Oil 500ml`, a product nobody has bought yet, which the flat design couldn't hold.

### The copy we keep on purpose

`order_items.unit_price` repeats `products.list_price` for most lines, which looks like a 3NF violation. They are different facts, though. `list_price` is today's price, and `unit_price` is the price that sale was made at. Basmati Rice went from 2450 to 2650 PKR in July. Without the copy, the price rise would rewrite last year's revenue. A sale's price never changes after the sale, so the copy can't go out of step. A test changes a list price and checks that an old order's revenue stays the same.

### Constraints

| Table | Rules |
| --- | --- |
| categories | name not blank; tax_rate between 0 and 1; name unique per company |
| customers | name and city not blank; email lowercase and shaped like an email; email unique per company |
| products | name not blank; list_price ≥ 0; name unique per company; category must be the same company's |
| orders | order_ref not blank and unique per company; customer must be the same company's |
| order_items | quantity > 0; unit_price ≥ 0; order and product must be the same company's; deleting an order deletes its lines |

### ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "contains"
    products ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        bigint category_id PK
        text name "unique per org"
        numeric tax_rate "0 to 1"
    }
    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email "unique per org, lowercase"
        text city "current city"
    }
    products {
        text org_id PK
        bigint product_id PK
        bigint category_id FK "(org_id, category_id)"
        text name "unique per org"
        numeric list_price "today's price"
    }
    orders {
        text org_id PK
        bigint order_id PK
        text order_ref "unique per org"
        bigint customer_id FK "(org_id, customer_id)"
        date order_date
    }
    order_items {
        text org_id PK
        bigint order_id PK "FK (org_id, order_id)"
        bigint product_id PK "FK (org_id, product_id)"
        int quantity "> 0"
        numeric unit_price "price at time of sale (kept on purpose)"
    }
```

## The tools (prompt 6)

| Tool | What it does | Input |
| --- | --- | --- |
| `describe_schema` | Each table's purpose, columns, primary key, foreign keys, unique and check constraints, and the caller's row count. It reads Postgres's own catalog, so it always matches the live schema, and it returns no sample rows. | none |
| `answer_business_question` | One of ten fixed, parameterized queries: `monthly_revenue`, `top_products`, `top_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `price_changes`, `slow_movers`, `inactive_customers` | `question` (enum), optional `from` / `to` (YYYY-MM-DD), `limit` (1 to 50) |
| `compare_designs` | The same question asked of `staging.flat_sales` and of the normalized tables, with the differences and the anomaly behind them | `comparison`: `customer_cities`, `total_revenue`, `product_prices`, `product_list` |

All three are `readOnlyHint: true`, scoped to the caller's company, and return structured content with a short text summary. `whoami` and the admin-only `list_company_members` are kept from step 4.

## Testing

- `npm run typecheck`: passes.
- `npm test`: **91 tests in 6 files pass** (2026-12-08). The run creates its own database on the `step-05-test` branch, applies all five migrations and drops it afterwards.
  - `test/schema.test.ts`: the migrations ran in order with checksums; the 1NF and 2NF tables were dropped; every spreadsheet line became exactly one order line with the same revenue (worked out by hand in JavaScript); and the database refuses a cross-company foreign key, a quantity of 0, a negative price, a tax rate over 1, an uppercase or malformed email, a missing city and a duplicate email within a company. A list-price change leaves past revenue alone, and the seed is idempotent.
  - `test/sales-tools.test.ts`: the three tools are read-only and take no SQL or company. Each of the ten questions answers. Monthly revenue and the top customer match the spreadsheet worked out by hand. Period filters work, a backwards period and an unknown question are refused, and each comparison finds its planted anomaly.
  - `test/isolation.test.ts`: Tenant isolation. Two companies with different data never see each other's customers, products, totals, row counts or comparisons. A member sees the same data as their admin. An `orgId` argument is ignored. Nobody can reach the demo company. `list_company_members` is still admin-only.
  - `test/auth.test.ts`, `test/mcp-auth.test.ts` and `test/cimd-fetch.test.ts`: the step 4 auth tests, unchanged.
- Migrations: applied to `dev`, then again to show nothing reruns ("Already up to date"), then to the fresh `step-05` branch, where all five applied cleanly.
- Deployed 2026-12-08 as `learn-mcp-step-05` (version 61b7a211). `/mcp` without a token answers 401.
- Claude and ChatGPT: tested by hand on 2026-12-08 after the secrets were set and the company was seeded. Screenshots: `claude.png`, `claude-2.png`, `claude-3.png`, `chatgpt.png` and `chatgpt-2.png`.

### Prompts to try in Claude and ChatGPT

1. "Explain how my Stockroom sales database is designed: the tables, their keys, and why the order lines keep their own price."
2. "Who were my top five customers last month?"
3. "Which product category brought in the most revenue this year, and how did monthly revenue change over the year?"
4. "Which customers haven't ordered in the last three months?"
5. "Our old sales spreadsheet gave Karachi Foods two different cities. Why did that happen, and how does the new database prevent it?"

## Security

- **No SQL from the model.** Each tool runs SQL written and reviewed in this project, with values passed as parameters (`$1`, `$2`, …), never pasted into the query. An enum picks the query, so the model can't read another company's rows, change data or run something expensive. A test sends `DROP TABLE orders` as a question, and it's refused.
- **Tenant scoping.** Every query filters on `org_id = $1`, where `$1` is the company from the verified token. No tool input names a company or user. A test passes an `orgId` argument, and it's ignored. The isolation tests show that one company never sees another's customers, products or totals, and that the demo company's data is out of everyone's reach. The database adds a second wall: foreign keys include `org_id`, so no row can point at another company's row.
- **Read-only transactions** with a statement timeout, so the tools can't write even if their SQL were wrong.
- **Secrets.** `DATABASE_URL` and `BETTER_AUTH_SECRET` are Wrangler secrets in production and live in the git-ignored `.dev.vars` locally. `.dev.vars.example` holds only placeholders. Errors are logged without the connection string, and the model gets a short message with no internal details.
- **Kept from step 4:** OAuth through Better Auth, tokens bound to this server's `/mcp` audience, the role re-checked on every request, the exact CIMD allowlist and the redirect allowlist.

## Known limits

- **The Worker connects as the Neon owner role.** Tenant isolation is enforced in the application, by the `org_id` filter in every query. Step 6 adds row-level security and a connector role without `BYPASSRLS`, so the database enforces it too.
- **No Hyperdrive yet.** Each tool call opens a new TLS connection to Neon, which adds latency. Step 6 adds Hyperdrive.
- **The normalizing migrations run once.** A spreadsheet imported later into `staging.flat_sales` isn't normalized automatically. An import tool belongs in a later step (Queues, step 12).
- **Neon's free plan suspends idle computes,** so the first call after a quiet spell is slower.
- **`npm audit` reports `ws` in Wrangler, Miniflare and the Vitest plugin** (development tools only, the same as step 4). The fix needs a newer Wrangler than the pinned 4.169.1, so it's left until the pinned tools are upgraded together.
- **Dates are the caller's job.** The server doesn't know "today", so the model works out periods like "last month" and passes `from` and `to`.

## Reflection

- **What I learned:** A flat spreadsheet repeats facts on every row, and that causes update, insert and delete anomalies. Normalizing one form at a time (1NF, 2NF, 3NF) stores each fact once. Putting `org_id` in every key means the database itself refuses a link to another company's row, and keeping the sale price on each order line is a copy I keep on purpose.
- **What was hard, and how I got past it:** Telling 2NF and 3NF apart, and deciding which city a customer really lives in when the rows disagree. I got past it by writing down what each column depends on (the order, the product, or another non-key column), and by checking every figure the tools give against the spreadsheet worked out another way.
- **What I will learn next on my own:** Row-level security and Hyperdrive on Neon (step 6), so the database enforces tenant isolation instead of only my queries, and how to change tables that are already in use without downtime.
