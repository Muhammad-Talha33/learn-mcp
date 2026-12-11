import { describe, expect, it } from "vitest";
import { DatabaseUnavailableError, isUnavailable } from "../src/db";
import { ERROR_TYPE_META, recoverable } from "../src/tool-helpers";

// Step 18: staging's first get_order failed with SQLSTATE 58000 from Hyperdrive
// (the Neon compute was waking up) and was reported as a plain "error". These
// SQLSTATEs now become DatabaseUnavailableError, so logs say unavailable: true
// and the client is told to retry once.

describe("isUnavailable", () => {
  it("treats Hyperdrive's system_error and connection-class errors as the database being away", () => {
    expect(isUnavailable({ code: "58000" })).toBe(true);
    expect(isUnavailable({ code: "08006" })).toBe(true);
    expect(isUnavailable({ code: "08001" })).toBe(true);
  });

  it("leaves query errors and errors without a code alone", () => {
    expect(isUnavailable({ code: "42P01" })).toBe(false); // undefined_table: a real bug
    expect(isUnavailable({ code: "57014" })).toBe(false); // statement timeout: our own limit
    expect(isUnavailable(new Error("boom"))).toBe(false);
    expect(isUnavailable(undefined)).toBe(false);
  });
});

describe("a tool whose database is away", () => {
  it("answers DatabaseUnavailableError and keeps the SQLSTATE for the log", async () => {
    const lines: string[] = [];
    const original = console.error;
    console.error = (line: string) => lines.push(line);
    try {
      const tool = recoverable({ orgId: "o", requestId: "r" }, "get_order", async () => {
        throw new DatabaseUnavailableError("the database didn't answer", "58000");
      });
      const result = await tool({}, {} as never);
      expect(result.isError).toBe(true);
      expect((result as { _meta?: Record<string, unknown> })._meta?.[ERROR_TYPE_META]).toBe("DatabaseUnavailableError");
    } finally {
      console.error = original;
    }
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ tool: "get_order", code: "58000", unavailable: true });
  });
});
