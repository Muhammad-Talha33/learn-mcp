import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";
import { createOrder } from "../../src/orders";
import { callTool, orgOf, plantCompany, resetWriteLimit, rpc, seedCompany, sql } from "../mcp";
import { accessTokenFor, addMember, connectAs, signIn } from "../oauth";

// The draft order tools through /mcp with real tokens, against this run's
// Neon database: a draft built over several calls, kept in the user's own
// UserState object, submitted as a real order exactly once.

type DraftView = {
  has_draft: boolean;
  order_ref: string | null;
  customer: string | null;
  customer_email: string | null;
  lines: { product: string; quantity: number; list_price: number | null; line_total: number | null }[];
  estimated_total: number;
};
type Submitted = {
  order_ref: string;
  customer_email: string;
  lines: { product: string; quantity: number; unit_price: number; line_total: number }[];
  total: number;
  already_submitted: boolean;
  draft: string;
};

let token = "";
let org = "";
let products: { name: string; list_price: number }[] = [];
let customers: { name: string; email: string }[] = [];

async function ok<T>(name: string, args: Record<string, unknown> = {}, as = token): Promise<T> {
  const result = await callTool(as, name, args);
  expect(result.isError ?? false, `${name}: ${result.content[0]?.text}`).toBe(false);
  return result.structuredContent as T;
}

async function refused(name: string, args: Record<string, unknown> = {}, as = token): Promise<string> {
  const result = await callTool(as, name, args);
  expect(result.isError, `${name} should have been refused`).toBe(true);
  return result.content[0]?.text ?? "";
}

const ordersWithRef = async (ref: string) =>
  (await sql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_ref = $2", [org, ref], { org }))[0]?.n;

beforeAll(async () => {
  token = await connectAs("drafts@example.com");
  org = await orgOf(token);
  await seedCompany(org);
  products = await sql("SELECT name, list_price::float8 AS list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT 3", [org], { org });
  customers = await sql("SELECT name, email FROM customers WHERE org_id = $1 ORDER BY email LIMIT 2", [org], { org });
  expect(products).toHaveLength(3);
  expect(customers).toHaveLength(2);
}, 120_000);

// This file makes far more than 20 writes as one user, so each test starts
// with an empty write log (the limit is tested in rate-limit.test.ts).
beforeEach(async () => {
  await resetWriteLimit(token);
});

describe("the draft tools are described for the model", () => {
  it("marks view_draft read-only, clear_draft destructive, and takes no company or user", async () => {
    const { tools } = (await rpc(token, "tools/list", {})).result as {
      tools: { name: string; annotations?: Record<string, unknown>; inputSchema: { properties?: Record<string, unknown> } }[];
    };
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("view_draft")?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get("add_to_draft")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(byName.get("clear_draft")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(byName.get("submit_draft")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    for (const name of ["add_to_draft", "view_draft", "clear_draft", "submit_draft"]) {
      const inputs = Object.keys(byName.get(name)?.inputSchema.properties ?? {});
      for (const forbidden of ["orgId", "org_id", "userId", "user_id", "object", "name", "price", "unit_price"]) {
        expect(inputs, name).not.toContain(forbidden);
      }
    }
  });
});

describe("a draft built over several calls", () => {
  it("is kept between calls, priced at today's list price, and submitted as one real order", async () => {
    const [p1, p2] = products;
    const [c1] = customers;
    if (!p1 || !p2 || !c1) throw new Error("seed data missing");

    expect((await ok<DraftView>("view_draft")).has_draft).toBe(false);
    // Message 1: the customer. Message 2: two products. Message 3: more of one.
    await ok("add_to_draft", { customer_email: c1.email.toUpperCase() });
    await ok("add_to_draft", { items: [{ product: p1.name.toLowerCase(), quantity: 2 }, { product: p2.name, quantity: 1 }] });
    const view = await ok<DraftView>("add_to_draft", { items: [{ product: p1.name, quantity: 3 }] });

    expect(view.customer_email).toBe(c1.email);
    // Names are stored as the catalog spells them, quantities added up.
    expect(view.lines.map((l) => [l.product, l.quantity])).toEqual([
      [p1.name, 5],
      [p2.name, 1],
    ]);
    expect(view.lines[0]?.list_price).toBe(p1.list_price);
    expect(view.estimated_total).toBeCloseTo(p1.list_price * 5 + p2.list_price, 2);
    expect(await ordersWithRef(view.order_ref ?? "")).toBe(0);

    const submitted = await ok<Submitted>("submit_draft");
    expect(submitted.order_ref).toBe(view.order_ref);
    expect(submitted.already_submitted).toBe(false);
    expect(submitted.draft).toBe("cleared");
    expect(submitted.lines.map((l) => [l.product, l.quantity, l.unit_price])).toEqual([
      [p1.name, 5, p1.list_price],
      [p2.name, 1, p2.list_price],
    ]);

    // In Neon, once, with its lines.
    expect(await ordersWithRef(submitted.order_ref)).toBe(1);
    const lines = await sql<{ n: number }>(
      "SELECT count(*)::int AS n FROM order_items i JOIN orders o USING (org_id, order_id) WHERE o.org_id = $1 AND o.order_ref = $2",
      [org, submitted.order_ref],
      { org },
    );
    expect(lines[0]?.n).toBe(2);
    expect((await ok<DraftView>("view_draft")).has_draft).toBe(false);
  });

  it("is the same draft from another client: it belongs to the user, not to a connection", async () => {
    const [p1] = products;
    const other = await connectAs("drafts@example.com");
    await ok("add_to_draft", { items: [{ product: p1?.name, quantity: 4 }] });
    const seen = await ok<DraftView>("view_draft", {}, other);
    expect(seen.lines.map((l) => [l.product, l.quantity])).toEqual([[p1?.name, 4]]);
    await ok("clear_draft", {}, other);
    expect((await ok<DraftView>("view_draft")).has_draft).toBe(false);
  });
});

describe("submit_draft is safe to retry", () => {
  it("returns the saved order, not a second one, when the first answer was lost", async () => {
    const [p1] = products;
    const [c1] = customers;
    const view = await ok<DraftView>("add_to_draft", { customer_email: c1?.email, items: [{ product: p1?.name, quantity: 1 }] });
    const ref = view.order_ref ?? "";
    // The first submit saved the order, then the connection dropped before
    // the draft was cleared: the order exists and the draft is still there.
    await forTenant(
      { db: env.HYPERDRIVE, orgId: org },
      (query) => createOrder(query, org, { customerEmail: c1?.email ?? "", items: [{ product: p1?.name ?? "", quantity: 1 }], orderDate: "2026-12-01", orderRef: ref }),
      { write: true },
    );
    const retried = await ok<Submitted>("submit_draft");
    expect(retried.already_submitted).toBe(true);
    expect(retried.order_ref).toBe(ref);
    expect(retried.draft).toBe("cleared");
    expect(await ordersWithRef(ref)).toBe(1);
  });

  it("creates exactly one order when two submits of the same draft arrive at once", async () => {
    const [, p2] = products;
    const [, c2] = customers;
    const view = await ok<DraftView>("add_to_draft", { customer_email: c2?.email, items: [{ product: p2?.name, quantity: 7 }] });
    const results = await Promise.all([callTool(token, "submit_draft"), callTool(token, "submit_draft")]);
    // One of them saves the order. The other either finds it saved (it read
    // the draft before the first one cleared it) or finds no draft left (it
    // arrived after): never a second order.
    const created = results.filter((r) => !r.isError && (r.structuredContent as Submitted).already_submitted === false);
    expect(created).toHaveLength(1);
    for (const other of results.filter((r) => !created.includes(r))) {
      if (other.isError) expect(other.content[0]?.text).toContain("no draft");
      else expect((other.structuredContent as Submitted).already_submitted).toBe(true);
    }
    expect(await ordersWithRef(view.order_ref ?? "")).toBe(1);
    expect((await ok<DraftView>("view_draft")).has_draft).toBe(false);
  });
});

describe("clear errors that leave the draft unchanged", () => {
  it("refuses to submit with no draft, no customer or no products", async () => {
    expect(await refused("submit_draft")).toContain("no draft");
    await ok("add_to_draft", { items: [{ product: products[0]?.name, quantity: 1 }] });
    expect(await refused("submit_draft")).toContain("no customer");
    await ok("clear_draft", { product: products[0]?.name });
    await ok("add_to_draft", { customer_email: customers[0]?.email });
    expect(await refused("submit_draft")).toContain("no products");
    await ok("clear_draft");
  });

  it("names an unknown product or customer and adds nothing", async () => {
    await ok("add_to_draft", { customer_email: customers[0]?.email, items: [{ product: products[0]?.name, quantity: 1 }] });
    const before = await ok<DraftView>("view_draft");
    expect(await refused("add_to_draft", { items: [{ product: "Imaginary Tea 1kg", quantity: 1 }, { product: products[1]?.name, quantity: 1 }] })).toContain(
      '"Imaginary Tea 1kg"',
    );
    expect(await refused("add_to_draft", { customer_email: "nobody@example.com" })).toContain("nobody@example.com");
    expect(await refused("clear_draft", { product: "Imaginary Tea 1kg" })).toContain("isn't on the draft");
    expect(await ok<DraftView>("view_draft")).toEqual(before);
    await ok("clear_draft");
  });

  it("refuses arguments that try to pick another company or user", async () => {
    for (const extra of [{ org_id: "org-x" }, { orgId: "org-x" }, { userId: "someone" }]) {
      const reply = await rpc(token, "tools/call", { name: "add_to_draft", arguments: { items: [{ product: products[0]?.name, quantity: 1 }], ...extra } }, "add_to_draft");
      const result = reply.result as { isError?: boolean } | undefined;
      expect(reply.error !== undefined || result?.isError === true, JSON.stringify(extra)).toBe(true);
    }
    expect((await ok<DraftView>("view_draft")).has_draft).toBe(false);
  });
});

describe("tenant isolation", () => {
  it("keeps one person's drafts in two companies apart, and never finds the other company's names", async () => {
    // Kiran is in their own company (seeded) and in Zebra's company too.
    const cookie = await signIn("kiran.drafts@example.com");
    const own = await accessTokenFor(cookie);
    const ownOrg = await orgOf(own);
    await seedCompany(ownOrg);
    const zebra = await connectAs("zebra.drafts@example.com");
    const zebraOrg = await orgOf(zebra);
    await plantCompany(zebraOrg, "Zebra");
    await addMember(zebraOrg, "kiran.drafts@example.com", "member");
    const inZebra = await accessTokenFor(cookie, zebraOrg);
    expect(await orgOf(inZebra)).toBe(zebraOrg);

    // A draft in Zebra's company, with Zebra's own customer and product.
    await ok("add_to_draft", { customer_email: "zebra.corner@example.com", items: [{ product: "Zebra Crisps 100g", quantity: 3 }] }, inZebra);

    // The same person, back in their own company: no draft, and Zebra's names don't exist here.
    const mine = await ok<DraftView>("view_draft", {}, own);
    expect(mine.has_draft).toBe(false);
    expect(JSON.stringify(mine)).not.toContain("Zebra");
    expect(await refused("add_to_draft", { items: [{ product: "Zebra Crisps 100g", quantity: 1 }] }, own)).toContain("No product named");
    expect(await refused("add_to_draft", { customer_email: "zebra.corner@example.com" }, own)).toContain("No customer");

    // Zebra's own admin has a separate draft of their own, also empty.
    expect((await ok<DraftView>("view_draft", {}, zebra)).has_draft).toBe(false);

    // Submitting in Zebra's company writes to Zebra's company only.
    const submitted = await ok<Submitted>("submit_draft", {}, inZebra);
    const where = await sql<{ org_id: string }>("SELECT org_id FROM orders WHERE order_ref = $1", [submitted.order_ref], { org: zebraOrg });
    expect(where.map((r) => r.org_id)).toEqual([zebraOrg]);
    const leaked = await sql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_ref = $2", [ownOrg, submitted.order_ref], { org: ownOrg });
    expect(leaked[0]?.n).toBe(0);
  });

  it("works the same for an enterprise company on its own database", async () => {
    const dana = await connectAs("dana.drafts@example.com");
    const danaOrg = await orgOf(dana);
    await env.AUTH_DB.prepare(`INSERT INTO "tenant" ("org_id", "tier", "db_binding") VALUES (?, 'enterprise', 'DEDICATED_DB_1')`).bind(danaOrg).run();
    await plantCompany(danaOrg, "Delta", "DEDICATED_DB_1");
    const view = await ok<DraftView>("add_to_draft", { customer_email: "delta.corner@example.com", items: [{ product: "Delta Crisps 100g", quantity: 2 }] }, dana);
    const submitted = await ok<Submitted>("submit_draft", {}, dana);
    expect(submitted.order_ref).toBe(view.order_ref);
    const inOwn = await sql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_ref = $2", [danaOrg, submitted.order_ref], {
      org: danaOrg,
      db: "DEDICATED_DB_1",
    });
    expect(inOwn[0]?.n).toBe(1);
    const inShared = await sql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE order_ref = $1", [submitted.order_ref], { org: danaOrg });
    expect(inShared[0]?.n).toBe(0);
  });
});
