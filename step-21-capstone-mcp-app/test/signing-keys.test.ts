import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { ENVIRONMENTS, SIGNING_KEY_TABLES } from "../environments";
import { createAuth, signingKeyTable } from "../src/auth";

// Staging and production share one D1 sign-in database, but each signs tokens
// with its own key, kept in its own table and encrypted with its own
// BETTER_AUTH_SECRET. With one shared table, staging found production's key,
// couldn't decrypt it and failed every sign-in ("Failed to decrypt private
// key"). These tests build a staging and a production auth on the local test
// D1, with different secrets, and check neither ever reads the other's key.

const STAGING = {
  ...env,
  BETTER_AUTH_URL: ENVIRONMENTS.staging.url,
  AUTH_KEY_TABLE: ENVIRONMENTS.staging.signingKeyTable,
  BETTER_AUTH_SECRET: "staging-test-secret-0123456789abcdef0123456789",
} as Env;
const PRODUCTION = {
  ...env,
  BETTER_AUTH_URL: ENVIRONMENTS.production.url,
  AUTH_KEY_TABLE: ENVIRONMENTS.production.signingKeyTable,
  BETTER_AUTH_SECRET: "production-test-secret-0123456789abcdef01234567",
} as Env;

/** The key ids an environment publishes at /api/auth/jwks (creating its key the first time). */
async function publishedKids(target: Env): Promise<string[]> {
  const response = await createAuth(target).handler(new Request(`${target.BETTER_AUTH_URL}/api/auth/jwks`));
  expect(response.status, await response.clone().text()).toBe(200);
  const body = (await response.json()) as { keys: { kid: string }[] };
  return body.keys.map((k) => k.kid);
}

/** The key ids stored in one table. Table names come only from SIGNING_KEY_TABLES. */
async function storedKids(table: (typeof SIGNING_KEY_TABLES)[number]): Promise<string[]> {
  const { results } = await env.AUTH_DB.prepare(`SELECT "id" FROM "${table}"`).all<{ id: string }>();
  return results.map((r) => r.id);
}

describe("signing keys per environment", () => {
  beforeEach(async () => {
    // The local test database only: start each test with no keys.
    for (const table of SIGNING_KEY_TABLES) await env.AUTH_DB.prepare(`DELETE FROM "${table}"`).run();
  });

  it("gives every environment its own table, and production keeps the original one", () => {
    const tables = Object.values(ENVIRONMENTS).map((e) => e.signingKeyTable);
    expect(new Set(tables).size).toBe(tables.length);
    expect(ENVIRONMENTS.production.signingKeyTable).toBe("jwks");
    expect(ENVIRONMENTS.staging.signingKeyTable).toBe("jwks_staging");
    expect(ENVIRONMENTS.dev.signingKeyTable).toBe("jwks_dev");
  });

  it("keeps staging's and production's keys apart in the shared database", async () => {
    const production = await publishedKids(PRODUCTION);
    // Production signed first, as on the live server: staging must not see its key.
    expect(await storedKids("jwks_staging")).toEqual([]);
    const staging = await publishedKids(STAGING);

    expect(production).toHaveLength(1);
    expect(staging).toHaveLength(1);
    expect(staging[0]).not.toBe(production[0]);
    expect(await storedKids("jwks")).toEqual(production);
    expect(await storedKids("jwks_staging")).toEqual(staging);
    expect(await storedKids("jwks_dev")).toEqual([]);
  });

  it("lets each environment sign with its own key and secret, whichever signed first", async () => {
    await publishedKids(PRODUCTION);
    const sign = (target: Env) => createAuth(target).api.signJWT({ body: { payload: { sub: "signing-key-test" } } });
    // Each must decrypt only its own private key: this threw on staging before.
    const staging = await sign(STAGING);
    const production = await sign(PRODUCTION);
    const kidOf = (token: string) => (JSON.parse(atob(token.split(".")[0]!.replace(/-/g, "+").replace(/_/g, "/"))) as { kid: string }).kid;
    expect(kidOf(staging.token)).toBe((await storedKids("jwks_staging"))[0]);
    expect(kidOf(production.token)).toBe((await storedKids("jwks"))[0]);
  });

  it("shows why: two secrets sharing one table can't both sign (the bug this prevents)", async () => {
    const sharedStaging = { ...STAGING, AUTH_KEY_TABLE: "jwks" } as Env;
    await createAuth(PRODUCTION).api.signJWT({ body: { payload: { sub: "signing-key-test" } } });
    await expect(createAuth(sharedStaging).api.signJWT({ body: { payload: { sub: "signing-key-test" } } })).rejects.toThrow(/decrypt/i);
  });

  it("refuses an unknown key table instead of falling back to a shared one", () => {
    expect(() => signingKeyTable({ AUTH_KEY_TABLE: "jwks_other" } as unknown as Env)).toThrow(/AUTH_KEY_TABLE must be one of/);
    expect(() => createAuth({ ...env, AUTH_KEY_TABLE: "" } as unknown as Env)).toThrow(/AUTH_KEY_TABLE/);
    expect(signingKeyTable({ AUTH_KEY_TABLE: "jwks_staging" } as Env)).toBe("jwks_staging");
  });
});
