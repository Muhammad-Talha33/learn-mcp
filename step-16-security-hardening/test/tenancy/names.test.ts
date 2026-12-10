import { describe, expect, it } from "vitest";
import { settingsKey } from "../../src/settings";
import { envelopeFor, logFields, tenantKey, tenantObjectName, type Tenant } from "../../src/tenant";
import { TenantDatabaseMissing, databaseFor } from "../../src/tenant-router";

// Unit tests for the tenant helpers and the router: no database, no network.
// Every name a later step stores something under (KV keys, Durable Object
// names, queue messages, log lines) is built by these, so they must always
// start with the company and never let one company's name pass for another's.

const asma: Tenant = {
  orgId: "org-asma",
  userId: "user-asma",
  role: "admin",
  tier: "shared",
  database: null,
  clientId: "client-1",
  requestId: "req-1",
  scopes: [],
};
const dana: Tenant = { ...asma, orgId: "org-dana", userId: "user-dana", tier: "enterprise", database: "DEDICATED_DB_1" };

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(asma, "settings")).toBe("org:org-asma:settings");
    expect(tenantKey(asma, "report", "2026-12")).toBe("org:org-asma:report:2026-12");
    expect(settingsKey(asma)).toBe("org:org-asma:settings");
  });

  it("gives two companies different keys for the same thing", () => {
    expect(tenantKey(asma, "settings")).not.toBe(tenantKey(dana, "settings"));
  });

  it("refuses a part that could fake another company's prefix", () => {
    // With a colon allowed, asma's "x:org:org-dana" part would read like Dana's key.
    expect(() => tenantKey(asma, "x:org:org-dana")).toThrow();
    expect(() => tenantKey({ orgId: "org-asma:org:org-dana" }, "settings")).toThrow();
    expect(() => tenantKey(asma, "")).toThrow();
    expect(() => tenantKey(asma, "a b")).toThrow();
    expect(() => tenantKey(asma)).toThrow();
  });
});

describe("tenantObjectName", () => {
  it("names per-user state by company and user, and company state by company", () => {
    expect(tenantObjectName(asma)).toBe("org:org-asma:user:user-asma");
    expect(tenantObjectName(asma, "company")).toBe("org:org-asma");
    expect(tenantObjectName({ orgId: "org-dana", userId: "user-asma" })).not.toBe(tenantObjectName(asma));
  });

  it("refuses ids that could fake another name", () => {
    expect(() => tenantObjectName({ orgId: "org-asma", userId: "x:user:y" })).toThrow();
  });
});

describe("the tenant envelope and log fields", () => {
  it("carry the company, the user and the request, and nothing else", () => {
    expect(envelopeFor(asma)).toEqual({ orgId: "org-asma", userId: "user-asma", requestId: "req-1" });
    expect(logFields(dana)).toEqual({ org: "org-dana", requestId: "req-1" });
  });
});

describe("the tenant router", () => {
  const shared = { connectionString: "postgres://shared" } as Hyperdrive;
  const dedicated = { connectionString: "postgres://dedicated-1" } as Hyperdrive;
  const env = { HYPERDRIVE: shared, DEDICATED_DB_1: dedicated, AUTH_DB: {} };

  it("sends a shared company to the shared database", () => {
    expect(databaseFor(env, asma)).toBe(shared);
  });

  it("sends an enterprise company to its own database", () => {
    expect(databaseFor(env, dana)).toBe(dedicated);
  });

  it("fails closed when an enterprise company's binding is missing, never falling back to shared", () => {
    expect(() => databaseFor(env, { tier: "enterprise", database: "DEDICATED_DB_9" })).toThrow(TenantDatabaseMissing);
    expect(() => databaseFor(env, { tier: "enterprise", database: null })).toThrow(TenantDatabaseMissing);
  });

  it("only hands out DEDICATED_DB_n bindings that really are Hyperdrive", () => {
    // A tenant row naming another binding (the shared one, or D1) is refused.
    expect(() => databaseFor(env, { tier: "enterprise", database: "HYPERDRIVE" })).toThrow(TenantDatabaseMissing);
    expect(() => databaseFor(env, { tier: "enterprise", database: "AUTH_DB" })).toThrow(TenantDatabaseMissing);
    expect(() =>
      databaseFor({ ...env, DEDICATED_DB_2: {} } as typeof env, { tier: "enterprise", database: "DEDICATED_DB_2" }),
    ).toThrow(TenantDatabaseMissing);
  });
});
