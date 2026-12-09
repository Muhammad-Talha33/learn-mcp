import { describe, expect, it } from "vitest";
import { CsvError, parseCsv } from "../../src/csv";
import { Rejected } from "../../src/db";
import { IMPORT_LIMITS, type ImportRow, importMessages, newImportId, planBatches, readImportCsv } from "../../src/imports";

// The parts of bulk_import_orders that need no database or queue: reading the
// CSV, checking its shape, and cutting it into batches. Pure functions, so
// these run in milliseconds.

const HEADER = "order_ref,order_date,customer_email,product,quantity,unit_price";

function rejected(csv: string): string {
  try {
    readImportCsv(csv);
  } catch (error) {
    expect(error).toBeInstanceOf(Rejected);
    return (error as Error).message;
  }
  throw new Error("expected the CSV to be rejected");
}

describe("parseCsv", () => {
  it("reads quotes, escaped quotes, commas and line breaks inside quotes", () => {
    const records = parseCsv('a,b,c\r\n"x, y","say ""hi""","two\nlines"\n');
    expect(records).toEqual([
      { line: 1, fields: ["a", "b", "c"] },
      { line: 2, fields: ["x, y", 'say "hi"', "two\nlines"] },
    ]);
  });

  it("strips a byte-order mark and skips blank lines but keeps counting them", () => {
    const records = parseCsv("﻿a,b\n\n1,2\n\r\n3,4");
    expect(records.map((r) => r.line)).toEqual([1, 3, 5]);
    expect(records[0]?.fields).toEqual(["a", "b"]);
  });

  it("numbers a record by the line it starts on, after a quoted line break", () => {
    const records = parseCsv('a\n"one\ntwo"\nthree');
    expect(records.map((r) => r.line)).toEqual([1, 2, 4]);
  });

  it("refuses a quote in the middle of a field and an unclosed quote", () => {
    expect(() => parseCsv('a,b\n1,x"y')).toThrow(CsvError);
    expect(() => parseCsv('a,b\n1,"open')).toThrow(CsvError);
  });
});

describe("readImportCsv", () => {
  it("reads the columns in any order, by name, and leaves unit_price optional", () => {
    const rows = readImportCsv("Quantity,product,order_ref,customer_email,order_date\n3, Tea 250g ,ORD-1,a@example.com,2026-11-01");
    expect(rows).toEqual([
      { row: 2, order_ref: "ORD-1", order_date: "2026-11-01", customer_email: "a@example.com", product: "Tea 250g", quantity: "3", unit_price: "" },
    ]);
  });

  it("refuses a header with a missing, unknown or repeated column, and says there is no company column", () => {
    const message = rejected("order_ref,order_date,customer_email,product,org_id\nX,2026-11-01,a@example.com,Tea,1");
    expect(message).toContain("missing quantity");
    expect(message).toContain('unknown "org_id"');
    expect(message).toContain("no column for the company");
    expect(rejected(`${HEADER},quantity\nX,2026-11-01,a@example.com,Tea,1,,1`)).toContain("repeated quantity");
  });

  it("refuses an empty file, a header with no rows, and an unreadable file", () => {
    expect(rejected("")).toContain("empty");
    expect(rejected(HEADER)).toContain("no rows");
    expect(rejected(`${HEADER}\nX,"2026-11-01`)).toContain("couldn't be read");
  });

  it("refuses a file that is too long or has too many rows, before reading any row", () => {
    expect(rejected("x".repeat(IMPORT_LIMITS.characters + 1))).toContain("characters");
    const many = Array.from({ length: IMPORT_LIMITS.rows + 1 }, (_, i) => `R-${i},2026-11-01,a@x.co,T,1,`).join("\n");
    expect(rejected(`${HEADER}\n${many}`)).toContain(`${IMPORT_LIMITS.rows + 1} rows`);
  });

  it("refuses a row with an over-long field or more fields than the header, naming the line", () => {
    expect(rejected(`${HEADER}\nX,2026-11-01,a@example.com,${"T".repeat(201)},1,`)).toContain("Line 2");
    expect(rejected(`${HEADER}\nX,2026-11-01,a@example.com,Tea,1,,extra`)).toContain("Line 2 has 7 fields");
  });

  it("refuses an order with more than 25 lines", () => {
    const lines = Array.from({ length: IMPORT_LIMITS.orderLines + 1 }, () => "BIG-1,2026-11-01,a@example.com,Tea,1,").join("\n");
    expect(rejected(`${HEADER}\n${lines}`)).toContain("at most 25");
  });

  it("doesn't judge values: a bad date or quantity is for the consumer, row by row", () => {
    const rows = readImportCsv(`${HEADER}\nX,yesterday,not-an-email,Tea,-4,abc`);
    expect(rows).toHaveLength(1);
  });
});

describe("planBatches", () => {
  const row = (n: number, ref: string): ImportRow => ({
    row: n,
    order_ref: ref,
    order_date: "2026-11-01",
    customer_email: "a@example.com",
    product: "Tea",
    quantity: "1",
    unit_price: "",
  });

  it("cuts batches of about 50 rows and never splits an order", () => {
    // 45 one-line orders, then a 10-line order: the 10 lines go together into batch 2.
    const rows = [...Array.from({ length: 45 }, (_, i) => row(i + 2, `ONE-${i}`)), ...Array.from({ length: 10 }, (_, i) => row(i + 47, "TEN-1"))];
    const batches = planBatches(rows);
    expect(batches.map((b) => b.length)).toEqual([45, 10]);
    expect(batches[1]?.every((r) => r.order_ref === "TEN-1")).toBe(true);
  });

  it("groups an order's lines even when they aren't next to each other in the file", () => {
    const batches = planBatches([row(2, "A-1"), row(3, "B-1"), row(4, "A-1")]);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.map((r) => r.row)).toEqual([2, 4, 3]);
  });

  it("covers every row exactly once, with a row without order_ref on its own", () => {
    const rows = Array.from({ length: 230 }, (_, i) => row(i + 2, i % 7 === 0 ? "" : `R-${Math.floor(i / 3)}`));
    const batches = planBatches(rows);
    expect(batches.flat().map((r) => r.row).sort((a, b) => a - b)).toEqual(rows.map((r) => r.row));
    for (const batch of batches) expect(batch.length).toBeLessThanOrEqual(IMPORT_LIMITS.batchRows + IMPORT_LIMITS.orderLines);
  });
});

describe("the queue messages", () => {
  it("wrap every batch in the same tenant envelope, numbered from 1", () => {
    const envelope = { orgId: "org1", userId: "user1", requestId: "req1" };
    const id = newImportId();
    expect(id).toMatch(/^IMP-[A-HJ-NP-Z2-9]{8}$/);
    const messages = importMessages(envelope, id, [[], []]);
    expect(messages.map((m) => [m.v, m.batch, m.importId, m.envelope])).toEqual([
      [1, 1, id, envelope],
      [1, 2, id, envelope],
    ]);
  });
});
