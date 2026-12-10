import { z } from "zod";
import { CsvError, parseCsv } from "./csv";
import { type Query, Rejected } from "./db";
import type { TenantEnvelope } from "./tenant";

// Bulk order imports (step 12): everything except the tools and the queue
// handler. The tool (src/import-tools.ts) checks the CSV's shape and plans
// the batches; the consumer (src/import-consumer.ts) validates each row and
// writes the orders. Both reach Neon only through the tenant router, so every
// query here runs inside forTenant()'s transaction, with the company set and
// row-level security on, and every query still filters on org_id = $1 as
// defence in depth (test/query-check.test.ts proves it).

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export const IMPORT_LIMITS = {
  /** The CSV travels inside the tool call, through the model's context, so keep it small. */
  characters: 100_000,
  /** Data rows, not counting the header. */
  rows: 1_000,
  /** Characters in one field. Longer than any real reference, email or product name. */
  field: 200,
  /** Rows per queue message. One message is one transaction in the consumer. */
  batchRows: 50,
  /** Lines on one order, as for create_order and the draft. */
  orderLines: 25,
  /** Messages per sendBatch call: 10 batches of 50 rows stay well under the 256 KB a call may carry. */
  sendChunk: 10,
} as const;

// ---------------------------------------------------------------------------
// The CSV's columns
// ---------------------------------------------------------------------------

/** Every column the import reads, in the order the sample file uses. */
export const COLUMNS = ["order_ref", "order_date", "customer_email", "product", "quantity", "unit_price"] as const;
export type Column = (typeof COLUMNS)[number];
/** unit_price may be left out: each line is then sold at the product's list price. */
const REQUIRED: readonly Column[] = ["order_ref", "order_date", "customer_email", "product", "quantity"];

/** One CSV row as it travels on the queue: still text, validated by the consumer. */
export interface ImportRow {
  /** The CSV line the row starts on (line 1 is the header). */
  row: number;
  order_ref: string;
  order_date: string;
  customer_email: string;
  product: string;
  quantity: string;
  unit_price: string;
}

/** A queue message: the tenant envelope from the verified request, and up to 50 rows. */
export interface ImportMessage {
  v: 1;
  envelope: TenantEnvelope;
  importId: string;
  /** 1, 2, 3 ... of the import's batches, for logs. */
  batch: number;
  rows: ImportRow[];
}

// What the consumer accepts off the queue. The envelope and the rows are the
// whole message: no company, user or price comes from anywhere else, and a
// row can't carry a company because strictObject refuses any extra field.
const Id = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
const Cell = z.string().max(IMPORT_LIMITS.field);
export const ImportMessageSchema = z.strictObject({
  v: z.literal(1),
  envelope: z.strictObject({ orgId: Id, userId: Id, requestId: z.string().max(100) }),
  importId: z.string().regex(/^IMP-[A-Z0-9]{8}$/),
  batch: z.number().int().min(1).max(IMPORT_LIMITS.rows),
  rows: z
    .array(
      z.strictObject({
        row: z.number().int().min(2).max(1_000_000),
        order_ref: Cell,
        order_date: Cell,
        customer_email: Cell,
        product: Cell,
        quantity: Cell,
        unit_price: Cell,
      }),
    )
    .min(1)
    .max(IMPORT_LIMITS.orderLines + IMPORT_LIMITS.batchRows),
});

/** A short readable import id, such as IMP-7KQ2M9XA. */
export function newImportId(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `IMP-${Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("")}`;
}

/**
 * Reads the CSV and checks its shape: size, header and field lengths. It
 * doesn't judge the rows' values (that is the consumer's job, row by row, so
 * one bad row never stops the rest). Throws Rejected with a message for the
 * model when the file as a whole can't be imported.
 */
export function readImportCsv(csv: string): ImportRow[] {
  if (csv.length > IMPORT_LIMITS.characters) {
    throw new Rejected(
      `The CSV is ${csv.length.toLocaleString("en-US")} characters; the most one call can take is ${IMPORT_LIMITS.characters.toLocaleString("en-US")}, because the file travels through the chat. Split it into smaller files of up to ${IMPORT_LIMITS.rows} rows and import each one.`,
    );
  }
  let records;
  try {
    records = parseCsv(csv);
  } catch (error) {
    if (error instanceof CsvError) throw new Rejected(`The CSV couldn't be read: ${error.message} Nothing was imported.`);
    throw error;
  }
  const [header, ...data] = records;
  if (!header) throw new Rejected("The CSV is empty. Send the header line and at least one row.");

  const names = header.fields.map((name) => name.trim().toLowerCase());
  const unknown = names.filter((name) => !(COLUMNS as readonly string[]).includes(name));
  const missing = REQUIRED.filter((name) => !names.includes(name));
  const repeated = names.filter((name, i) => names.indexOf(name) !== i);
  if (unknown.length || missing.length || repeated.length) {
    const problems = [
      missing.length ? `missing ${missing.join(", ")}` : "",
      unknown.length ? `unknown ${unknown.map((n) => `"${n.slice(0, 40)}"`).join(", ")}` : "",
      repeated.length ? `repeated ${[...new Set(repeated)].join(", ")}` : "",
    ].filter(Boolean);
    throw new Rejected(
      `The header line doesn't fit: ${problems.join("; ")}. The columns are ${COLUMNS.join(", ")} (unit_price is optional; leave it out to use today's list price), in any order. ` +
        "There is no column for the company: orders always go into the company you are signed in to. Fix the header and try again; nothing was imported.",
    );
  }
  if (!data.length) throw new Rejected("The CSV has a header but no rows. Nothing was imported.");
  if (data.length > IMPORT_LIMITS.rows) {
    throw new Rejected(`The CSV has ${data.length} rows; the most one import takes is ${IMPORT_LIMITS.rows}. Split it into smaller files and import each one.`);
  }

  const rows: ImportRow[] = [];
  for (const record of data) {
    const long = record.fields.find((field) => field.length > IMPORT_LIMITS.field);
    if (long !== undefined) {
      throw new Rejected(`Line ${record.line} has a field longer than ${IMPORT_LIMITS.field} characters. Check that line (often a missing comma or quote) and try again; nothing was imported.`);
    }
    if (record.fields.length > names.length) {
      throw new Rejected(`Line ${record.line} has ${record.fields.length} fields but the header has ${names.length}. Check for an extra comma or a missing quote; nothing was imported.`);
    }
    const value = (column: Column) => {
      const at = names.indexOf(column);
      return at < 0 ? "" : (record.fields[at] ?? "").trim();
    };
    rows.push({
      row: record.line,
      order_ref: value("order_ref"),
      order_date: value("order_date"),
      customer_email: value("customer_email"),
      product: value("product"),
      quantity: value("quantity"),
      unit_price: value("unit_price"),
    });
  }

  // An order's lines must travel in one message, so they can be saved in one
  // transaction; an order can have at most 25 lines, as anywhere else.
  const lines = new Map<string, number>();
  for (const row of rows) if (row.order_ref) lines.set(row.order_ref, (lines.get(row.order_ref) ?? 0) + 1);
  const big = [...lines].find(([, count]) => count > IMPORT_LIMITS.orderLines);
  if (big) {
    throw new Rejected(`Order ${big[0].slice(0, 40)} has ${big[1]} lines; an order can have at most ${IMPORT_LIMITS.orderLines}. Split it into two orders with different order_refs and try again; nothing was imported.`);
  }
  return rows;
}

/**
 * Splits the rows into batches of about 50, keeping every order's lines
 * together (a batch can go a little over 50 to finish an order). Orders keep
 * the order of their first row in the file.
 */
export function planBatches(rows: ImportRow[]): ImportRow[][] {
  const groups = new Map<string, ImportRow[]>();
  for (const row of rows) {
    // A row with no order_ref is its own group; the consumer will fail it.
    const key = row.order_ref ? `ref:${row.order_ref}` : `row:${row.row}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const batches: ImportRow[][] = [];
  let current: ImportRow[] = [];
  for (const group of groups.values()) {
    if (current.length && current.length + group.length > IMPORT_LIMITS.batchRows) {
      batches.push(current);
      current = [];
    }
    current.push(...group);
  }
  if (current.length) batches.push(current);
  return batches;
}

/** The queue messages for an import, each wrapped in the tenant envelope. */
export function importMessages(envelope: TenantEnvelope, importId: string, batches: ImportRow[][]): ImportMessage[] {
  return batches.map((rows, i) => ({ v: 1, envelope, importId, batch: i + 1, rows }));
}

// ---------------------------------------------------------------------------
// Recording an import and its rows
// ---------------------------------------------------------------------------

export type ImportStatus = "in_progress" | "finished" | "refused" | "failed";

/** Records a new import. Runs in a write transaction for the caller's company. */
export async function recordImport(
  query: Query,
  org: string,
  importId: string,
  startedBy: string,
  totalRows: number,
  totalBatches: number,
): Promise<void> {
  await query(
    `INSERT INTO order_imports (org_id, import_id, started_by, total_rows, total_batches)
     VALUES ($1, $2, $3, $4, $5)`,
    [org, importId, startedBy, totalRows, totalBatches],
  );
}

export interface LockedImport {
  status: ImportStatus;
  started_by: string;
  total_rows: number;
}

/**
 * Locks the import's row for the rest of the transaction. Batches of one
 * import are written one at a time, so the count that decides "finished"
 * always sees every committed batch. Null if the company has no such import:
 * another company's import looks exactly like one that doesn't exist.
 */
export async function lockImport(query: Query, org: string, importId: string): Promise<LockedImport | null> {
  const [found] = await query<{ status: ImportStatus; started_by: string; total_rows: number }>(
    `SELECT status, started_by, total_rows FROM order_imports WHERE org_id = $1 AND import_id = $2 FOR UPDATE`,
    [org, importId],
  );
  return found ?? null;
}

/** The row numbers of this import already recorded, out of those given. */
export async function recordedRows(query: Query, org: string, importId: string, rows: number[]): Promise<Set<number>> {
  const found = await query<{ row_number: number }>(
    `SELECT row_number FROM order_import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = ANY($3::int[])`,
    [org, importId, rows],
  );
  return new Set(found.map((r) => r.row_number));
}

export interface RowOutcome {
  row: number;
  order_ref: string;
  status: "imported" | "failed";
  reason_code?: string;
  reason?: string;
}

/**
 * Records what happened to some rows. ON CONFLICT DO NOTHING keeps the first
 * outcome of a row: a row is decided once, and a redelivered message or the
 * dead-letter consumer can never turn an imported row into a failed one.
 */
export async function recordOutcomes(query: Query, org: string, importId: string, outcomes: RowOutcome[]): Promise<void> {
  if (!outcomes.length) return;
  await query(
    `INSERT INTO order_import_rows (org_id, import_id, row_number, status, order_ref, reason_code, reason)
     SELECT $1, $2, x.row_number, x.status, nullif(x.order_ref, ''), x.reason_code, x.reason
     FROM unnest($3::int[], $4::text[], $5::text[], $6::text[], $7::text[])
          AS x(row_number, status, order_ref, reason_code, reason)
     ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
    [
      org,
      importId,
      outcomes.map((o) => o.row),
      outcomes.map((o) => o.status),
      outcomes.map((o) => o.order_ref.slice(0, 200)),
      outcomes.map((o) => o.reason_code ?? null),
      outcomes.map((o) => (o.reason === undefined ? null : o.reason.slice(0, 500))),
    ],
  );
}

/** Marks the import finished once every row has an outcome. Returns whether it is finished now. */
export async function finishIfComplete(query: Query, org: string, importId: string): Promise<boolean> {
  const updated = await query(
    `UPDATE order_imports SET status = 'finished', finished_at = now()
     WHERE org_id = $1 AND import_id = $2 AND status = 'in_progress'
       AND total_rows <= (SELECT count(*) FROM order_import_rows WHERE org_id = $1 AND import_id = $2)
     RETURNING 1`,
    [org, importId],
  );
  return updated.length > 0;
}

/** Stops an import that is still running: refused (rights lost) or failed (couldn't be queued). Only the import of the person named. */
export async function stopImport(
  query: Query,
  org: string,
  importId: string,
  startedBy: string,
  status: "refused" | "failed",
  reason: string,
): Promise<void> {
  await query(
    `UPDATE order_imports SET status = $3, stop_reason = $4, finished_at = now()
     WHERE org_id = $1 AND import_id = $2 AND started_by = $5 AND status = 'in_progress'`,
    [org, importId, status, reason.slice(0, 500), startedBy],
  );
}

// ---------------------------------------------------------------------------
// Writing one batch of orders (the consumer)
// ---------------------------------------------------------------------------

const RowSchema = z.object({
  order_ref: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/, "order_ref must be letters, digits and hyphens, up to 40, starting with a letter or digit"),
  order_date: z.iso.date("order_date must be a date written YYYY-MM-DD"),
  customer_email: z.email("customer_email isn't an email address").max(254),
  product: z.string().min(1, "product is empty").max(120, "product is longer than 120 characters"),
  quantity: z
    .string()
    .regex(/^\d{1,5}$/, "quantity must be a whole number")
    .transform(Number)
    .pipe(z.number().int().min(1, "quantity must be at least 1").max(10_000, "quantity can be at most 10,000")),
  unit_price: z
    .string()
    .regex(/^(\d{1,8}(\.\d{1,2})?)?$/, "unit_price must be a number of PKR with up to 2 decimals, or empty")
    .transform((text) => (text === "" ? null : Number(text))),
});

type ValidRow = z.infer<typeof RowSchema> & { row: number };

/** The first problem with a row, in words the user can act on, or the row itself. */
function validateRow(row: ImportRow, today: string): ValidRow | string {
  const parsed = RowSchema.safeParse(row);
  if (!parsed.success) return parsed.error.issues[0]?.message ?? "the row isn't valid";
  if (parsed.data.order_date > today) return `order_date ${parsed.data.order_date} is in the future (today is ${today} UTC)`;
  return { ...parsed.data, row: row.row };
}

/** A failed row. Values from the file are quoted, so the reason reads as data. */
function failed(row: ImportRow, reason_code: string, reason: string): RowOutcome {
  return { row: row.row, order_ref: row.order_ref, status: "failed", reason_code, reason };
}

/** A database error that means "this order doesn't fit", not "the server is in trouble". */
function isRowError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  // 22: bad data (a number out of range); 23: a constraint said no.
  return error instanceof Rejected || (typeof code === "string" && (code.startsWith("22") || code.startsWith("23")));
}

export interface BatchResult {
  imported: number;
  failed: number;
  /** Rows a previous delivery of this message already recorded. */
  skipped: number;
  finished: boolean;
}

/**
 * Writes one batch: must run inside a forTenant(..., { write: true })
 * transaction for the envelope's company, after lockImport() said the import
 * is in progress. For each order in the batch:
 *   - rows already recorded (a redelivery) are skipped;
 *   - every row is validated; an order with any bad row fails as a whole, and
 *     each of its rows says why;
 *   - the order and its lines are written inside a savepoint together with
 *     the rows' outcomes, so a refusal from the database (an order_ref that
 *     exists, a constraint) undoes only that order, and the batch goes on.
 * Any other error (the database went away) is thrown: the whole transaction
 * rolls back and the queue retries the message, which is safe because nothing
 * of it was saved.
 */
export async function writeBatch(query: Query, org: string, importId: string, rows: ImportRow[], today: string): Promise<BatchResult> {
  const done = await recordedRows(query, org, importId, rows.map((r) => r.row));
  const todo = rows.filter((r) => !done.has(r.row));
  const outcomes: RowOutcome[] = [];

  // Group the rows into orders, in file order.
  const orders = new Map<string, ImportRow[]>();
  for (const row of todo) {
    const key = row.order_ref ? `ref:${row.order_ref}` : `row:${row.row}`;
    orders.set(key, [...(orders.get(key) ?? []), row]);
  }

  // One lookup for all the batch's customers and products, scoped to the company.
  const valid = new Map<ImportRow, ValidRow>();
  for (const row of todo) {
    const checked = validateRow(row, today);
    if (typeof checked === "string") outcomes.push(failed(row, "invalid_row", checked));
    else valid.set(row, checked);
  }
  const emails = [...new Set([...valid.values()].map((r) => r.customer_email.toLowerCase()))];
  const names = [...new Set([...valid.values()].map((r) => r.product.toLowerCase()))];
  const customers = new Map(
    (emails.length
      ? await query<{ customer_id: string; email: string }>(
          `SELECT customer_id::text AS customer_id, email FROM customers WHERE org_id = $1 AND email = ANY($2::text[])`,
          [org, emails],
        )
      : []
    ).map((c) => [c.email, c.customer_id]),
  );
  const products = new Map(
    (names.length
      ? await query<{ product_id: string; name: string; list_price: number }>(
          `SELECT product_id::text AS product_id, name, list_price::float8 AS list_price FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])`,
          [org, names],
        )
      : []
    ).map((p) => [p.name.toLowerCase(), p]),
  );

  let savepoint = 0;
  for (const group of orders.values()) {
    // A row that failed validation fails its whole order: half an order is worse than none.
    const badRow = group.find((row) => !valid.has(row));
    if (badRow) {
      for (const row of group) {
        if (valid.has(row)) outcomes.push(failed(row, "order_has_bad_row", `not imported because line ${badRow.row} of the same order has a problem`));
      }
      continue;
    }
    const lines = group.map((row) => valid.get(row) as ValidRow);
    const first = lines[0] as ValidRow;
    const problem = orderProblem(lines, customers, products);
    if (problem) {
      for (const row of group) outcomes.push(failed(row, problem.code, problem.reason));
      continue;
    }

    savepoint += 1;
    const name = `order_${savepoint}`;
    await query(`SAVEPOINT ${name}`);
    try {
      const [inserted] = await query<{ order_id: string }>(
        `INSERT INTO orders (org_id, order_ref, customer_id, order_date)
         VALUES ($1, $2, $3, $4::date)
         ON CONFLICT (org_id, order_ref) DO NOTHING
         RETURNING order_id::text AS order_id`,
        [org, first.order_ref, customers.get(first.customer_email.toLowerCase()), first.order_date],
      );
      if (!inserted) {
        throw new Rejected(`your company already has an order "${first.order_ref}"; an import never changes an existing order`);
      }
      await query(
        `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT $1, $2::bigint, x.product_id, x.quantity, coalesce(x.unit_price, p.list_price)
         FROM unnest($3::bigint[], $4::int[], $5::numeric[]) AS x(product_id, quantity, unit_price)
         JOIN products AS p ON p.org_id = $1 AND p.product_id = x.product_id`,
        [
          org,
          inserted.order_id,
          lines.map((l) => products.get(l.product.toLowerCase())?.product_id),
          lines.map((l) => l.quantity),
          lines.map((l) => l.unit_price),
        ],
      );
      // The outcomes go in the same savepoint as the order: both or neither.
      await recordOutcomes(query, org, importId, group.map((row) => ({ row: row.row, order_ref: row.order_ref, status: "imported" as const })));
      await query(`RELEASE SAVEPOINT ${name}`);
    } catch (error) {
      if (!isRowError(error)) throw error;
      await query(`ROLLBACK TO SAVEPOINT ${name}`);
      const exists = error instanceof Rejected;
      for (const row of group) {
        outcomes.push(
          exists
            ? failed(row, "order_exists", error.message)
            : failed(row, "order_rejected", "the database refused this order (check the quantities and prices); nothing of it was saved"),
        );
      }
    }
  }

  await recordOutcomes(query, org, importId, outcomes);
  const finished = await finishIfComplete(query, org, importId);
  const failedCount = outcomes.length;
  return { imported: todo.length - failedCount, failed: failedCount, skipped: rows.length - todo.length, finished };
}

/** Why an order of valid rows can't be written, if it can't. */
function orderProblem(
  lines: ValidRow[],
  customers: Map<string, string>,
  products: Map<string, { product_id: string }>,
): { code: string; reason: string } | null {
  const first = lines[0] as ValidRow;
  if (lines.some((l) => l.order_date !== first.order_date || l.customer_email.toLowerCase() !== first.customer_email.toLowerCase())) {
    return { code: "order_mismatch", reason: `the lines of order "${first.order_ref}" don't all have the same order_date and customer_email` };
  }
  const names = lines.map((l) => l.product.toLowerCase());
  const repeated = names.find((n, i) => names.indexOf(n) !== i);
  if (repeated) return { code: "order_mismatch", reason: `order "${first.order_ref}" lists the product "${repeated}" more than once; put it on one line` };
  if (!customers.has(first.customer_email.toLowerCase())) {
    return { code: "unknown_customer", reason: `no customer with the email "${first.customer_email}" in your company` };
  }
  const unknown = lines.find((l) => !products.has(l.product.toLowerCase()));
  if (unknown) return { code: "unknown_product", reason: `no product named "${unknown.product}" in your catalog` };
  return null;
}

// ---------------------------------------------------------------------------
// get_import_status
// ---------------------------------------------------------------------------

export interface ImportSummary {
  import_id: string;
  status: ImportStatus;
  started_at: string;
  finished_at: string | null;
  stop_reason: string | null;
  total_rows: number;
  imported_rows: number;
  failed_rows: number;
  /** Rows not dealt with yet; once the import is refused or failed, rows that never will be. */
  pending_rows: number;
}

export interface ImportReport extends ImportSummary {
  failures: { row: number; order_ref: string | null; reason: string }[];
  failure_reasons: { reason_code: string; rows: number }[];
}

const SUMMARY = `
  SELECT i.import_id, i.status, to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
         to_char(i.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_at,
         i.stop_reason, i.total_rows,
         (SELECT count(*) FROM order_import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id AND r.status = 'imported')::int AS imported_rows,
         (SELECT count(*) FROM order_import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id AND r.status = 'failed')::int AS failed_rows
  FROM order_imports AS i`;

function withPending(row: Omit<ImportSummary, "pending_rows">): ImportSummary {
  return { ...row, pending_rows: Math.max(0, row.total_rows - row.imported_rows - row.failed_rows) };
}

/**
 * One of the caller's own imports, with up to `failureLimit` failed rows and a
 * count of failures by reason. Null for an import that isn't theirs: another
 * company's, another person's, or none at all read the same.
 */
export async function importReport(query: Query, org: string, userId: string, importId: string, failureLimit: number): Promise<ImportReport | null> {
  const [found] = await query<Omit<ImportSummary, "pending_rows">>(
    `${SUMMARY} WHERE i.org_id = $1 AND i.started_by = $2 AND i.import_id = $3`,
    [org, userId, importId],
  );
  if (!found) return null;
  const failures = await query<{ row: number; order_ref: string | null; reason: string }>(
    `SELECT row_number AS row, order_ref, reason FROM order_import_rows
     WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
     ORDER BY row_number LIMIT $3`,
    [org, importId, failureLimit],
  );
  const reasons = await query<{ reason_code: string; rows: number }>(
    `SELECT reason_code, count(*)::int AS rows FROM order_import_rows
     WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
     GROUP BY reason_code ORDER BY rows DESC, reason_code`,
    [org, importId],
  );
  return { ...withPending(found), failures, failure_reasons: reasons };
}

/** The caller's latest imports, newest first. */
export async function recentImports(query: Query, org: string, userId: string, limit: number): Promise<ImportSummary[]> {
  const rows = await query<Omit<ImportSummary, "pending_rows">>(
    `${SUMMARY} WHERE i.org_id = $1 AND i.started_by = $2 ORDER BY i.created_at DESC, i.import_id LIMIT $3`,
    [org, userId, limit],
  );
  return rows.map(withPending);
}
