import { describe, expect, it } from "vitest";
import { seedCompany, sql } from "./mcp";

// Both samples must load: npm run neon:seed:* uses them for live testing, and
// a bad sample row (a SKU the CHECK refuses) only shows up when it runs.
describe("the sample data", () => {
  it.each([
    ["chenab", "seed-test-chenab"],
    ["potohar", "seed-test-potohar"],
  ] as const)("loads the %s sample, and stock equals the sum of its movements", async (sample, org) => {
    expect(await seedCompany(org, sample)).toBe(8);
    expect(await seedCompany(org, sample)).toBe(0); // a second run adds nothing
    const mismatched = await sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM stock_levels l
       WHERE l.org_id = $1
         AND l.on_hand <> (SELECT coalesce(sum(qty_delta), 0) FROM stock_movements m WHERE m.org_id = l.org_id AND m.product_id = l.product_id)`,
      [org],
      { org }, // row-level security is forced on the owner too
    );
    expect(mismatched[0]?.n).toBe(0);
  });
});
