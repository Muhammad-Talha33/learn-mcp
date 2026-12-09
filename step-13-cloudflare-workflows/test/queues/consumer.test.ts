import { beforeAll, describe, expect, it } from "vitest";
import { retryDelay } from "../../src/import-consumer";
import { callTool, orgOf, plantCompany, seedCompany, sql } from "../mcp";
import { connectAs, connectAsMemberOf } from "../oauth";
import {
  DEAD_LETTER_QUEUE,
  type Who,
  deliver,
  importState,
  message,
  ordersWith,
  refPrefix,
  row,
  setEnterprise,
  setRole,
  startImport,
} from "./helpers";

// The queue consumer, called exactly as Cloudflare calls it: the Worker's own
// queue() handler with a batch of messages, against this run's Neon
// databases as stockroom_app. Each test starts an import in Neon the way
// bulk_import_orders does, then delivers its batches, sometimes twice,
// sometimes after the person lost their rights.
//
//   Ana   admin of a shared-tier company with the demo sales
//   Kim   another admin of Ana's company, removed mid-import
//   Lee   another admin of Ana's company, demoted to member mid-import
//   Bo    admin of another shared-tier company, rows marked "Bravo"
//   Dana  admin of an enterprise company on DEDICATED_DB_1
//   Eve   admin of a company whose database binding is missing

let ana: Who;
let kim: Who;
let lee: Who;
let bo: Who;
let dana: Who;
let eve: Who;
let customers: string[] = [];
let products: { name: string; list_price: number }[] = [];
let danaCustomer = "";
let danaProduct = "";
let existingRef = "";

async function who(token: string): Promise<{ orgId: string; userId: string }> {
  const me = (await callTool(token, "whoami")).structuredContent as { orgId: string; userId: string };
  return { orgId: me.orgId, userId: me.userId };
}

beforeAll(async () => {
  const anaToken = await connectAs("ana.imports@example.com");
  ana = await who(anaToken);
  await seedCompany(ana.orgId);
  kim = await who(await connectAsMemberOf(ana.orgId, "kim.imports@example.com", "admin"));
  lee = await who(await connectAsMemberOf(ana.orgId, "lee.imports@example.com", "admin"));

  bo = await who(await connectAs("bo.imports@example.com"));
  await plantCompany(bo.orgId, "Bravo");

  const danaToken = await connectAs("dana.imports@example.com");
  dana = { ...(await who(danaToken)), db: "DEDICATED_DB_1" };
  await setEnterprise(dana.orgId, "DEDICATED_DB_1");
  await seedCompany(dana.orgId, "DEDICATED_DB_1");

  const eveToken = await connectAs("eve.imports@example.com");
  eve = await who(eveToken);
  // Eve's company says it lives in a database this Worker has no binding for.
  await setEnterprise(eve.orgId, "DEDICATED_DB_9");

  customers = (await sql<{ email: string }>("SELECT email FROM customers WHERE org_id = $1 ORDER BY email LIMIT 2", [ana.orgId], { org: ana.orgId })).map((c) => c.email);
  products = await sql("SELECT name, list_price::float8 AS list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT 2", [ana.orgId], { org: ana.orgId });
  existingRef = (await sql<{ order_ref: string }>("SELECT order_ref FROM orders WHERE org_id = $1 ORDER BY order_ref LIMIT 1", [ana.orgId], { org: ana.orgId }))[0]?.order_ref ?? "";
  const dOpts = { org: dana.orgId, db: "DEDICATED_DB_1" as const };
  danaCustomer = (await sql<{ email: string }>("SELECT email FROM customers WHERE org_id = $1 ORDER BY email LIMIT 1", [dana.orgId], dOpts))[0]?.email ?? "";
  danaProduct = (await sql<{ name: string }>("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 1", [dana.orgId], dOpts))[0]?.name ?? "";
  expect(customers).toHaveLength(2);
  expect(products).toHaveLength(2);
  expect(existingRef && danaCustomer && danaProduct).toBeTruthy();
}, 240_000);

/** A good one-line order for Ana's company. */
const good = (n: number, ref: string, extra: Partial<Parameters<typeof row>[1]> = {}) =>
  row(n, { order_ref: ref, customer_email: customers[0], product: products[0]?.name, quantity: "2", ...extra });

describe("a batch from the queue", () => {
  it("writes one order per order_ref, prices each line, records every row, and finishes the import", async () => {
    const p = refPrefix();
    const [first, second] = products;
    if (!first || !second) throw new Error("seed data missing");
    const id = await startImport(ana, 3);
    const result = await deliver([
      message(ana, id, 1, [
        good(2, `${p}-1`, { unit_price: "99.50" }),
        good(3, `${p}-1`, { product: second.name, quantity: "1" }),
        good(4, `${p}-2`),
      ]),
    ]);
    expect(result.explicitAcks).toEqual(result.ids);
    expect(result.retryMessages).toEqual([]);

    const state = await importState(ana, id);
    expect(state).toMatchObject({ status: "finished", finished: true });
    expect(state.rows.map((r) => [r.row, r.status])).toEqual([[2, "imported"], [3, "imported"], [4, "imported"]]);
    expect(await ordersWith(ana, [`${p}-1`, `${p}-2`])).toBe(2);

    // The file's price where it gave one, today's list price where it didn't.
    const lines = await sql<{ product: string; unit_price: number }>(
      `SELECT p.name AS product, i.unit_price::float8 AS unit_price FROM order_items i
       JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
       JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
       WHERE o.org_id = $1 AND o.order_ref = $2 ORDER BY p.name`,
      [ana.orgId, `${p}-1`],
      { org: ana.orgId },
    );
    expect(lines).toEqual([
      { product: first.name, unit_price: 99.5 },
      { product: second.name, unit_price: second.list_price },
    ]);
  });

  it("changes nothing when a message is delivered again, before or after the import finished", async () => {
    const p = refPrefix();
    const id = await startImport(ana, 2, 2);
    const batch1 = message(ana, id, 1, [good(2, `${p}-1`)]);
    const batch2 = message(ana, id, 2, [good(3, `${p}-2`)]);

    await deliver([batch1]);
    // At least once: the same message again, in the same batch and as a retry.
    const again = await deliver([batch1, batch1]);
    expect(again.explicitAcks).toEqual(again.ids);
    await deliver([batch1], undefined, 2);
    expect((await importState(ana, id)).status).toBe("in_progress");

    await deliver([batch2]);
    await deliver([batch1, batch2]);
    const state = await importState(ana, id);
    expect(state.status).toBe("finished");
    expect(state.rows).toHaveLength(2);
    expect(state.rows.every((r) => r.status === "imported")).toBe(true);
    expect(await ordersWith(ana, [`${p}-1`])).toBe(1);
    expect(await ordersWith(ana, [`${p}-2`])).toBe(1);
  });

  it("fails bad rows one by one with a reason code, and still imports the good ones", async () => {
    const p = refPrefix();
    const rows = [
      good(2, `${p}-1`, { quantity: "0" }), // invalid_row
      good(3, `${p}-1`), // order_has_bad_row
      good(4, `${p}-2`, { customer_email: "nobody@example.com" }), // unknown_customer
      good(5, `${p}-3`, { product: "No Such Product 1kg" }), // unknown_product
      good(6, `${p}-4`, { order_date: "2999-01-01" }), // invalid_row (future)
      good(7, existingRef), // order_exists
      good(8, `${p}-5`), // order_mismatch: two customers on one order
      good(9, `${p}-5`, { customer_email: customers[1] }),
      good(10, `${p}-6`, { unit_price: "12.345" }), // invalid_row
      good(11, `${p}-7`), // imported
    ];
    const id = await startImport(ana, rows.length);
    await deliver([message(ana, id, 1, rows)]);

    const state = await importState(ana, id);
    expect(state.status).toBe("finished");
    expect(Object.fromEntries(state.rows.map((r) => [r.row, r.reason_code ?? r.status]))).toEqual({
      2: "invalid_row",
      3: "order_has_bad_row",
      4: "unknown_customer",
      5: "unknown_product",
      6: "invalid_row",
      7: "order_exists",
      8: "order_mismatch",
      9: "order_mismatch",
      10: "invalid_row",
      11: "imported",
    });
    expect(await ordersWith(ana, [`${p}-1`, `${p}-2`, `${p}-3`, `${p}-4`, `${p}-5`, `${p}-6`])).toBe(0);
    expect(await ordersWith(ana, [`${p}-7`])).toBe(1);
    // The order that was already there is untouched: still exactly one.
    expect(await ordersWith(ana, [existingRef])).toBe(1);
  });
});

describe("authority is re-checked before every batch", () => {
  it("stops the import when the person who started it is removed mid-import", async () => {
    const p = refPrefix();
    const id = await startImport(kim, 2, 2);
    await deliver([message(kim, id, 1, [good(2, `${p}-1`)])]);
    expect((await importState(ana, id)).status).toBe("in_progress");

    await setRole(ana.orgId, kim.userId, null);
    const result = await deliver([message(kim, id, 2, [good(3, `${p}-2`)])]);
    // Refusing is an answer, not an error: the message is acknowledged, never retried.
    expect(result.explicitAcks).toEqual(result.ids);

    const state = await importState(ana, id);
    expect(state.status).toBe("refused");
    expect(state.stop_reason).toContain("no longer a member");
    expect(await ordersWith(ana, [`${p}-1`])).toBe(1); // written while Kim was an admin
    expect(await ordersWith(ana, [`${p}-2`])).toBe(0);
    expect(state.rows.map((r) => r.row)).toEqual([2]);
  });

  it("stops the import when the person is demoted mid-import, and doesn't restart it if they are promoted again", async () => {
    const p = refPrefix();
    const id = await startImport(lee, 2, 2);
    await deliver([message(lee, id, 1, [good(2, `${p}-1`)])]);

    await setRole(ana.orgId, lee.userId, "member");
    await deliver([message(lee, id, 2, [good(3, `${p}-2`)])]);
    const state = await importState(ana, id);
    expect(state.status).toBe("refused");
    expect(state.stop_reason).toContain('"member"');
    expect(await ordersWith(ana, [`${p}-2`])).toBe(0);

    // A retry that arrives after Lee is an admin again still writes nothing:
    // the import was stopped, and stays stopped.
    await setRole(ana.orgId, lee.userId, "admin");
    await deliver([message(lee, id, 2, [good(3, `${p}-2`)])]);
    expect((await importState(ana, id)).status).toBe("refused");
    expect(await ordersWith(ana, [`${p}-2`])).toBe(0);
  });
});

describe("tenant isolation in the consumer", () => {
  it("writes nothing when an envelope names a company the user isn't in, and stops nothing there", async () => {
    const p = refPrefix();
    const id = await startImport(ana, 1);
    // Ana's own import, but the envelope says Bo's company.
    await deliver([message({ orgId: bo.orgId, userId: ana.userId }, id, 1, [good(2, `${p}-1`)])]);
    // And Bo's planted import, named from Ana's company.
    await deliver([message(ana, "IMP-BRAVOAAA", 1, [good(2, `${p}-2`)])]);

    expect((await importState(ana, id)).status).toBe("in_progress");
    expect((await importState(bo, "IMP-BRAVOAAA")).status).toBe("in_progress");
    expect(await ordersWith(ana, [`${p}-1`, `${p}-2`])).toBe(0);
    expect(await ordersWith(bo, [`${p}-1`, `${p}-2`])).toBe(0);
  });

  it("writes nothing into another person's import in the same company", async () => {
    const p = refPrefix();
    const id = await startImport(ana, 1);
    await deliver([message(lee, id, 1, [good(2, `${p}-1`)])]);
    const state = await importState(ana, id);
    expect(state.status).toBe("in_progress");
    expect(state.rows).toEqual([]);
    expect(await ordersWith(ana, [`${p}-1`])).toBe(0);
  });

  it("writes an enterprise company's import only to its own database", async () => {
    const p = refPrefix();
    const id = await startImport(dana, 1);
    await deliver([message(dana, id, 1, [row(2, { order_ref: `${p}-1`, customer_email: danaCustomer, product: danaProduct, quantity: "3" })])]);
    expect((await importState(dana, id)).status).toBe("finished");
    expect(await ordersWith(dana, [`${p}-1`])).toBe(1);
    // Nothing of it in the shared database, under Dana's company or anyone's.
    const shared = { orgId: dana.orgId, userId: dana.userId };
    expect(await ordersWith(shared, [`${p}-1`])).toBe(0);
    const [left] = await sql<{ n: number }>("SELECT count(*)::int AS n FROM order_imports WHERE import_id = $1", [id], { org: dana.orgId });
    expect(left?.n).toBe(0);
  });
});

describe("failures and the dead-letter queue", () => {
  it("retries a message whose company's database isn't bound, with a growing delay (10, 20, 40 ... seconds), and acks the others", async () => {
    const p = refPrefix();
    const anaId = await startImport(ana, 1);
    const eveMessage = message(eve, "IMP-EVEAAAAA", 1, [good(2, `${p}-9`)]);
    const result = await deliver([message(ana, anaId, 1, [good(2, `${p}-1`)]), eveMessage]);
    expect(result.explicitAcks).toEqual([result.ids[0]]);
    // The test harness reports which messages were retried, not the delay
    // asked for, so the delay is checked on retryDelay() itself below.
    expect(result.retryMessages.map((m) => m.msgId)).toEqual([result.ids[1]]);
    expect((await importState(ana, anaId)).status).toBe("finished");

    const third = await deliver([eveMessage], undefined, 3);
    expect(third.retryMessages.map((m) => m.msgId)).toEqual(third.ids);
    expect([1, 2, 3, 4, 10].map(retryDelay)).toEqual([10, 20, 40, 80, 120]);
  });

  it("acknowledges a message that doesn't fit, such as a row that carries a company, without writing it", async () => {
    const p = refPrefix();
    const id = await startImport(ana, 1);
    const smuggled = message(ana, id, 1, [good(2, `${p}-1`)]);
    (smuggled.rows[0] as unknown as Record<string, unknown>).org_id = bo.orgId;
    const result = await deliver([{ hello: "world" }, smuggled]);
    expect(result.explicitAcks).toEqual(result.ids);
    expect(result.retryMessages).toEqual([]);
    expect((await importState(ana, id)).rows).toEqual([]);
    expect(await ordersWith(ana, [`${p}-1`])).toBe(0);
  });

  it("marks a dead-lettered batch's rows failed so the import finishes, and keeps what was imported", async () => {
    const p = refPrefix();
    const id = await startImport(ana, 3, 2);
    await deliver([message(ana, id, 1, [good(2, `${p}-1`)])]);
    const batch2 = message(ana, id, 2, [good(3, `${p}-2`), good(4, `${p}-3`)]);
    await deliver([batch2], DEAD_LETTER_QUEUE);

    const state = await importState(ana, id);
    expect(state.status).toBe("finished");
    expect(state.rows.map((r) => [r.row, r.reason_code ?? r.status])).toEqual([
      [2, "imported"],
      [3, "server_retries_exhausted"],
      [4, "server_retries_exhausted"],
    ]);
    // A late copy of the batch on the main queue finds the import finished and writes nothing.
    await deliver([batch2]);
    expect(await ordersWith(ana, [`${p}-2`, `${p}-3`])).toBe(0);
    // And the dead-letter consumer is safe to repeat too.
    await deliver([batch2], DEAD_LETTER_QUEUE);
    expect((await importState(ana, id)).rows).toHaveLength(3);
  });
});
