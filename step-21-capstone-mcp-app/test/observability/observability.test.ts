import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLogLine } from "../../src/audit";
import { DatabaseUnavailableError } from "../../src/db";
import { elapsed, withSpan } from "../../src/observability";
import { ERROR_TYPE_META, recoverable } from "../../src/tool-helpers";
import { callTool, callToolOnce, orgOf, resetWriteLimit, seedCompany } from "../mcp";
import { connectAs, connectAsMemberOf } from "../oauth";

// Step 17: every tool call leaves one structured JSON log line (the step 16
// audit line, now with duration and error type), and no log line ever holds
// a secret, a token, an email or a row. These tests read the lines the Worker
// prints, exactly as Workers Logs would store them.

type Line = Record<string, unknown>;

/** Every console line printed while `work` runs, raw. */
async function capture(work: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => lines.push(args.map(String).join(" ")));
  }
  try {
    await work();
  } finally {
    vi.restoreAllMocks();
  }
  return lines;
}

function parsed(lines: string[]): Line[] {
  return lines.flatMap((line) => {
    try {
      const value = JSON.parse(line) as unknown;
      return value && typeof value === "object" ? [value as Line] : [];
    } catch {
      return [];
    }
  });
}

/** The audit line for one tool, from the lines one call printed. */
function callLine(lines: string[], tool: string): Line {
  const found = parsed(lines).filter((l) => l.event === "audit" && l.tool === tool);
  expect(found, `one audit line for ${tool}`).toHaveLength(1);
  return found[0]!;
}

const ADMIN_EMAIL = "obs.admin@example.com";
const MEMBER_EMAIL = "obs.member@example.com";
let admin = "";
let member = "";
let org = "";

beforeAll(async () => {
  admin = await connectAs(ADMIN_EMAIL);
  org = await orgOf(admin);
  await seedCompany(org, "chenab");
  member = await connectAsMemberOf(org, MEMBER_EMAIL);
});

describe("the tool-call log line", () => {
  // Writes below are made by one admin; the write limit (20 a minute) is
  // tested in test/user-state/, so it is reset here as step 16 learned.
  beforeEach(async () => {
    await resetWriteLimit(admin);
  });
  afterEach(() => vi.restoreAllMocks());

  it("records tool, user, company, request, duration and outcome for a read", async () => {
    const line = callLine(await capture(() => callTool(admin, "list_products", {})), "list_products");
    expect(line).toMatchObject({ org, event: "audit", tool: "list_products", outcome: "ok", write: false, role: "admin", error_type: null });
    expect(typeof line.user).toBe("string");
    expect(typeof line.requestId).toBe("string");
    expect(typeof line.duration_ms).toBe("number");
    expect(line.duration_ms as number).toBeGreaterThanOrEqual(0);
  });

  it("holds exactly the audit fields, and nothing from the arguments or the answer", async () => {
    const line = callLine(await capture(() => callTool(admin, "get_purchase_order", { po_ref: "PO-NOSUCH1X" })), "get_purchase_order");
    expect(Object.keys(line).sort()).toEqual(
      ["client", "duration_ms", "error_type", "event", "org", "outcome", "requestId", "role", "tool", "user", "write"].sort(),
    );
    expect(JSON.stringify(line)).not.toContain("PO-NOSUCH1X");
  });

  it("names the kind of error: an order that isn't found", async () => {
    const line = callLine(await capture(() => callTool(admin, "get_purchase_order", { po_ref: "PO-NOSUCH2X" })), "get_purchase_order");
    expect(line).toMatchObject({ outcome: "error", error_type: "not_found" });
  });

  it("names the kind of error: a staff member refused an admin-only tool", async () => {
    const line = callLine(await capture(() => callTool(member, "list_audit_log", {})), "list_audit_log");
    expect(line).toMatchObject({ outcome: "refused", error_type: "forbidden", role: "staff" });
  });

  it("names the kind of error: a write the tool rejected", async () => {
    const lines = await capture(() => callToolOnce(admin, "record_stock_movement", { sku: "RICE-5KG", kind: "adjust", qty: 0 }));
    const line = callLine(lines, "record_stock_movement");
    expect(line).toMatchObject({ outcome: "error", error_type: "rejected", write: true });
  });

  it("never holds a secret, a token or an email, even for tools that answer with emails", async () => {
    const lines = await capture(async () => {
      await callTool(admin, "whoami");
      await callTool(admin, "list_company_members");
      await callTool(member, "list_company_members");
      await callTool(admin, "get_purchase_order", { po_ref: "PO-NOSUCH3X" });
    });
    const all = lines.join("\n");
    expect(parsed(lines).filter((l) => l.event === "audit")).toHaveLength(4);
    for (const secret of [env.BETTER_AUTH_SECRET, env.CONFIRMATION_SECRET, admin, member, ADMIN_EMAIL, MEMBER_EMAIL]) {
      expect(all).not.toContain(secret);
    }
    expect(all).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
  });
});

describe("server errors", () => {
  afterEach(() => vi.restoreAllMocks());

  it("are logged by class name and code, never by message, and labelled for the call log", async () => {
    const tenant = { orgId: "org-obs-unit", requestId: "req-obs-unit" };
    const failing = recoverable(tenant, "list_products", async () => {
      // A database error's message can quote row values; it must not reach a log.
      throw new DatabaseUnavailableError("password=hunter2 for buyer@example.com");
    });
    let result: Awaited<ReturnType<typeof failing>> | undefined;
    const lines = await capture(async () => {
      result = await failing({}, {} as never);
    });
    expect((result as { _meta?: Record<string, unknown> })._meta?.[ERROR_TYPE_META]).toBe("DatabaseUnavailableError");
    const all = lines.join("\n");
    expect(all).toContain("DatabaseUnavailableError");
    expect(all).not.toContain("hunter2");
    expect(all).not.toContain("buyer@example.com");
    expect(parsed(lines)[0]).toMatchObject({ org: "org-obs-unit", requestId: "req-obs-unit", tool: "list_products", unavailable: true });
  });

  it("write the same field names as the call log", () => {
    const line = JSON.parse(
      auditLogLine(
        { orgId: "o", userId: "u", clientId: "c", requestId: "r", role: "staff" },
        { action: "get_purchase_order", outcome: "error", write: false, durationMs: 12, errorType: "DatabaseUnavailableError" },
      ),
    ) as Line;
    expect(line).toMatchObject({ org: "o", user: "u", tool: "get_purchase_order", duration_ms: 12, error_type: "DatabaseUnavailableError" });
  });
});

describe("custom spans", () => {
  it("return the work's value", async () => {
    await expect(withSpan("test.span", { "stockroom.org": "o" }, async () => 42)).resolves.toBe(42);
  });

  it("re-throw the work's own error unchanged", async () => {
    const error = new RangeError("kept");
    await expect(withSpan("test.span", {}, async () => Promise.reject(error))).rejects.toBe(error);
  });

  it("nest", async () => {
    const value = await withSpan("outer", {}, () => withSpan("inner", { n: 1 }, async () => "ok"));
    expect(value).toBe("ok");
  });

  it("measure elapsed time without going negative", () => {
    expect(elapsed(Date.now() + 10_000)).toBe(0);
    expect(elapsed(Date.now() - 5)).toBeGreaterThanOrEqual(0);
  });
});
