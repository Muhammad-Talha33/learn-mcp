import type { Query } from "./db";

// describe_schema: the shape of the sales database, read live from Postgres's
// own catalog, so it always matches what the migrations created. It returns
// each table's columns, keys and links (no sample rows, no indexes), which is
// what the model needs to explain the design, plus how many rows the caller's
// company has in each table.

/** The tables the tools use, in the order they are described. */
const TABLES = [
  { schema: "public", table: "categories", purpose: "One row per product category, with its sales tax rate." },
  { schema: "public", table: "customers", purpose: "One row per customer (a shop that buys from the company), with its current city." },
  { schema: "public", table: "products", purpose: "One row per product, with its category and today's list price." },
  { schema: "public", table: "orders", purpose: "One row per order: who ordered and when." },
  {
    schema: "public",
    table: "order_items",
    purpose: "One row per product on an order: quantity, and unit_price, the price that sale was made at (kept on purpose, so a price change never rewrites past sales).",
  },
  {
    schema: "staging",
    table: "flat_sales",
    purpose: "The original flat spreadsheet as imported: one row per order line, repeating customer and product details. Kept only to compare designs; the tools answer business questions from the tables above.",
  },
] as const;

export interface TableDescription {
  name: string;
  purpose: string;
  columns: { name: string; type: string; nullable: boolean }[];
  primaryKey: string[];
  foreignKeys: { columns: string[]; references: string; referencedColumns: string[] }[];
  unique: string[][];
  checks: string[];
  rowsInYourCompany: number;
}

// Restricts catalog queries to our tables. A fixed list, not input.
const TABLE_FILTER = TABLES.map((t) => `('${t.schema}', '${t.table}')`).join(", ");

export async function describeSchema(query: Query, org: string): Promise<TableDescription[]> {
  const columns = await query<{ schema: string; table: string; name: string; type: string; nullable: boolean }>(
    `SELECT table_schema AS schema, table_name AS table, column_name AS name,
            data_type AS type, is_nullable = 'YES' AS nullable
     FROM information_schema.columns
     WHERE (table_schema, table_name) IN (${TABLE_FILTER})
     ORDER BY table_schema, table_name, ordinal_position`,
  );

  // pg_constraint holds every key and check. conkey and confkey are column
  // numbers; the subqueries turn them into names, in key order.
  const constraints = await query<{
    schema: string;
    table: string;
    type: "p" | "f" | "u" | "c";
    columns: string[];
    ref_schema: string | null;
    ref_table: string | null;
    ref_columns: string[];
    definition: string;
  }>(
    `SELECT n.nspname AS schema, t.relname AS table, con.contype AS type,
            array(SELECT a.attname::text
                  FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
                  JOIN pg_attribute AS a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
                  ORDER BY k.ord) AS columns,
            rn.nspname AS ref_schema, rt.relname AS ref_table,
            array(SELECT a.attname::text
                  FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
                  JOIN pg_attribute AS a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
                  ORDER BY k.ord) AS ref_columns,
            pg_get_constraintdef(con.oid) AS definition
     FROM pg_constraint AS con
     JOIN pg_class AS t ON t.oid = con.conrelid
     JOIN pg_namespace AS n ON n.oid = t.relnamespace
     LEFT JOIN pg_class AS rt ON rt.oid = con.confrelid
     LEFT JOIN pg_namespace AS rn ON rn.oid = rt.relnamespace
     WHERE con.contype IN ('p', 'f', 'u', 'c')
       AND (n.nspname, t.relname) IN (${TABLE_FILTER})
     ORDER BY n.nspname, t.relname, con.contype, con.conname`,
  );

  const counts = await query<{ table: string; rows: number }>(
    `SELECT 'categories' AS table, count(*)::int AS rows FROM categories WHERE org_id = $1
     UNION ALL SELECT 'customers', count(*)::int FROM customers WHERE org_id = $1
     UNION ALL SELECT 'products', count(*)::int FROM products WHERE org_id = $1
     UNION ALL SELECT 'orders', count(*)::int FROM orders WHERE org_id = $1
     UNION ALL SELECT 'order_items', count(*)::int FROM order_items WHERE org_id = $1
     UNION ALL SELECT 'flat_sales', count(*)::int FROM staging.flat_sales WHERE org_id = $1`,
    [org],
  );

  return TABLES.map(({ schema, table, purpose }) => {
    const mine = constraints.filter((c) => c.schema === schema && c.table === table);
    const name = (s: string | null, t: string | null) => (s === "public" ? (t ?? "") : `${s}.${t}`);
    return {
      name: schema === "public" ? table : `${schema}.${table}`,
      purpose,
      columns: columns
        .filter((c) => c.schema === schema && c.table === table)
        .map(({ name: column, type, nullable }) => ({ name: column, type, nullable })),
      primaryKey: mine.find((c) => c.type === "p")?.columns ?? [],
      foreignKeys: mine
        .filter((c) => c.type === "f")
        .map((c) => ({ columns: c.columns, references: name(c.ref_schema, c.ref_table), referencedColumns: c.ref_columns })),
      unique: mine.filter((c) => c.type === "u").map((c) => c.columns),
      checks: mine.filter((c) => c.type === "c").map((c) => c.definition),
      rowsInYourCompany: counts.find((c) => c.table === table)?.rows ?? 0,
    };
  });
}
