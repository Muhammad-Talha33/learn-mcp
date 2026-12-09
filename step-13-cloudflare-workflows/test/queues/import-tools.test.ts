import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { callTool, orgOf, resetWriteLimit, rpc, seedCompany, sql } from "../mcp";
import { connectAs, connectAsMemberOf } from "../oauth";

// bulk_import_orders and get_import_status through /mcp with real tokens.
// The end-to-end test goes through the real local queue: the tool sends the
// batches, the local queue delivers them to this same Worker's queue()
// handler, and the test waits for get_import_status to say finished.

type Started = { import_id: string; status: string; rows_queued: number; batches: number };
type Report = {
  import_id: string;
  status: string;
  total_rows: number;
  imported_rows: number;
  failed_rows: number;
  pending_rows: number;
  stop_reason: string | null;
  failures?: { row: number; order_ref: string | null; reason: string }[];
  failure_reasons?: { reason_code: string; rows: number }[];
};

let admin = "";
let org = "";
let member = "";
let otherAdmin = "";
let outsider = "";
let customer = "";
let product = "";

const HEADER = "order_ref,order_date,customer_email,product,quantity,unit_price";

async function importsBy(token: string): Promise<number> {
  const me = (await callTool(token, "whoami")).structuredContent as { orgId: string; userId: string };
  const [found] = await sql<{ n: number }>(
    "SELECT count(*)::int AS n FROM order_imports WHERE org_id = $1 AND started_by = $2",
    [me.orgId, me.userId],
    { org: me.orgId },
  );
  return found?.n ?? 0;
}

async function status(token: string, importId?: string) {
  return callTool(token, "get_import_status", importId ? { import_id: importId } : {});
}

beforeAll(async () => {
  admin = await connectAs("imports.admin@example.com");
  org = await orgOf(admin);
  await seedCompany(org);
  member = await connectAsMemberOf(org, "imports.member@example.com", "member");
  otherAdmin = await connectAsMemberOf(org, "imports.second@example.com", "admin");
  outsider = await connectAs("imports.outsider@example.com");
  customer = (await sql<{ email: string }>("SELECT email FROM customers WHERE org_id = $1 ORDER BY email LIMIT 1", [org], { org }))[0]?.email ?? "";
  product = (await sql<{ name: string }>("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 1", [org], { org }))[0]?.name ?? "";
  expect(customer && product).toBeTruthy();
}, 180_000);

beforeEach(async () => {
  await resetWriteLimit(admin);
});

describe("the import tools are described for the model", () => {
  it("marks get_import_status read-only and bulk_import_orders a non-destructive write, and takes no company or user", async () => {
    const { tools } = (await rpc(admin, "tools/list", {})).result as {
      tools: { name: string; annotations?: Record<string, unknown>; inputSchema: { properties?: Record<string, unknown> } }[];
    };
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("bulk_import_orders")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(byName.get("get_import_status")?.annotations).toMatchObject({ readOnlyHint: true });
    expect(Object.keys(byName.get("bulk_import_orders")?.inputSchema.properties ?? {})).toEqual(["csv"]);
    expect(Object.keys(byName.get("get_import_status")?.inputSchema.properties ?? {})).toEqual(["import_id"]);
  });

  it("refuses a company or user smuggled in as an extra argument", async () => {
    const csv = `${HEADER}\nSMUG-1,2026-11-01,${customer},${product},1,`;
    for (const [name, valid] of [
      ["bulk_import_orders", { csv }],
      ["get_import_status", {}],
    ] as const) {
      for (const extra of [{ org_id: "someone-else" }, { orgId: "someone-else" }, { userId: "someone-else" }]) {
        const reply = await rpc(admin, "tools/call", { name, arguments: { ...valid, ...extra } }, name);
        const result = reply.result as { isError?: boolean } | undefined;
        expect(reply.error !== undefined || result?.isError === true, `${name} with ${Object.keys(extra)[0]}`).toBe(true);
      }
    }
    expect(await importsBy(admin)).toBe(0);
  });
});

describe("bulk_import_orders", () => {
  it("is only for company admins", async () => {
    const result = await callTool(member, "bulk_import_orders", { csv: `${HEADER}\nMEM-1,2026-11-01,${customer},${product},1,` });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("admin");
    expect(await importsBy(member)).toBe(0);
  });

  it("refuses a file with a bad header or too many rows before recording or queueing anything", async () => {
    const before = await importsBy(admin);
    const badHeader = await callTool(admin, "bulk_import_orders", { csv: `order_ref,company,quantity\nX,Other Co,1` });
    expect(badHeader.isError).toBe(true);
    expect(badHeader.content[0]?.text).toContain("no column for the company");
    const many = Array.from({ length: 1001 }, (_, i) => `BIG-${i},2026-11-01,${customer},${product},1,`).join("\n");
    const tooMany = await callTool(admin, "bulk_import_orders", { csv: `${HEADER}\n${many}` });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.content[0]?.text).toContain("1001 rows");
    expect(await importsBy(admin)).toBe(before);
  });

  it("imports in the background through the real queue, and get_import_status reports each failed row", async () => {
    const p = `E${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
    // 120 one-line orders (3 batches) and one row for a customer the company doesn't have.
    const lines = Array.from({ length: 120 }, (_, i) => `${p}-${i},2026-11-01,${customer},${product},1,`);
    lines.push(`${p}-X,2026-11-01,nobody@example.com,${product},1,`);
    const started = await callTool(admin, "bulk_import_orders", { csv: `${HEADER}\n${lines.join("\n")}` });
    expect(started.isError ?? false, started.content[0]?.text).toBe(false);
    const { import_id, rows_queued, batches } = started.structuredContent as Started;
    expect(import_id).toMatch(/^IMP-[A-Z0-9]{8}$/);
    expect([rows_queued, batches]).toEqual([121, 3]);

    let report: Report | undefined;
    for (let i = 0; i < 150; i++) {
      report = ((await status(admin, import_id)).structuredContent as { imports: Report[] }).imports[0];
      if (report?.status !== "in_progress") break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    expect(report).toMatchObject({ status: "finished", total_rows: 121, imported_rows: 120, failed_rows: 1, pending_rows: 0 });
    expect(report?.failures).toEqual([{ row: 122, order_ref: `${p}-X`, reason: expect.stringContaining("nobody@example.com") }]);
    expect(report?.failure_reasons).toEqual([{ reason_code: "unknown_customer", rows: 1 }]);

    const [orders] = await sql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_ref LIKE $2", [org, `${p}-%`], { org });
    expect(orders?.n).toBe(120);

    // The same file again: every order now exists, so nothing is imported twice.
    await resetWriteLimit(admin);
    const again = (await callTool(admin, "bulk_import_orders", { csv: `${HEADER}\n${lines.join("\n")}` })).structuredContent as Started;
    let second: Report | undefined;
    for (let i = 0; i < 150; i++) {
      second = ((await status(admin, again.import_id)).structuredContent as { imports: Report[] }).imports[0];
      if (second?.status !== "in_progress") break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    expect(second).toMatchObject({ status: "finished", imported_rows: 0, failed_rows: 121 });
    expect(second?.failure_reasons).toEqual([
      { reason_code: "order_exists", rows: 120 },
      { reason_code: "unknown_customer", rows: 1 },
    ]);
    const [still] = await sql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_ref LIKE $2", [org, `${p}-%`], { org });
    expect(still?.n).toBe(120);
    // Up to 6 minutes: over a slow link to Neon (about 200 ms a round trip)
    // each batch of 50 rows takes about a minute, and there are two imports.
  }, 360_000);
});

describe("get_import_status", () => {
  it("shows a person only their own imports: not another admin's, not another company's", async () => {
    const [mine] = (((await status(admin)).structuredContent as { imports: Report[] }).imports);
    expect(mine).toBeDefined();
    const id = mine?.import_id as string;

    for (const token of [otherAdmin, outsider]) {
      const result = await status(token, id);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(`No import ${id} that you started`);
      const list = (await status(token)).structuredContent as { imports: Report[] };
      expect(list.imports.map((i) => i.import_id)).not.toContain(id);
    }
    // And an id that doesn't exist reads the same as someone else's.
    expect((await status(admin, "IMP-ZZZZZZZZ")).content[0]?.text).toContain("No import IMP-ZZZZZZZZ that you started");
  });
});
