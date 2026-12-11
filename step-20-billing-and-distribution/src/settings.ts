import { z } from "zod";
import type { Query } from "./db";
import { type Tenant, tenantKey } from "./tenant";
import type { TenantData } from "./tenant-router";

// Per-company settings (book lesson 19.11: each company keeps its own rules as
// data, not code). Neon is the source of truth, in the company_settings table
// (migration 0007, under row-level security, in whichever database the
// company uses). Workers KV holds a copy under org:<orgId>:settings, built
// with tenantKey(), so a read usually skips the database and two companies
// can never share an entry.

export const CURRENCIES = ["PKR", "USD", "EUR", "GBP", "AED", "SAR"] as const;

export const Settings = z.object({
  currency: z.enum(CURRENCIES).describe("The currency the company reports in. Order amounts are recorded in PKR."),
  fiscal_year_start_month: z.number().int().min(1).max(12).describe("The month its fiscal year starts, 1 (January) to 12."),
  sales_threshold: z.number().min(0).describe("An order worth at least this much, before tax, counts as a large sale."),
  updated_at: z.string().nullable().describe("When an admin last changed them (ISO 8601, UTC); null if never."),
});
export type Settings = z.infer<typeof Settings>;

/** What a company has until an admin changes something. */
export const DEFAULT_SETTINGS: Settings = {
  currency: "PKR",
  fiscal_year_start_month: 7,
  sales_threshold: 100_000,
  updated_at: null,
};

/** Cached copies expire after five minutes even if nobody changes them. */
const CACHE_SECONDS = 300;

export function settingsKey(tenant: Pick<Tenant, "orgId">): string {
  return tenantKey(tenant, "settings");
}

const SELECT = `
  SELECT currency, fiscal_year_start_month::int AS fiscal_year_start_month,
         sales_threshold::float8 AS sales_threshold,
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
  FROM company_settings WHERE org_id = $1`;

/** One company's settings straight from Neon (exported for the query check). */
export async function readFromDatabase(query: Query, org: string): Promise<Settings> {
  const [row] = await query<Settings>(SELECT, [org]);
  return row ? Settings.parse(row) : DEFAULT_SETTINGS;
}

/** The company's settings, from the KV cache if it has them, else from Neon (and then cached). */
export async function readSettings(
  cache: KVNamespace,
  data: TenantData,
  tenant: Pick<Tenant, "orgId">,
): Promise<{ settings: Settings; cached: boolean }> {
  const key = settingsKey(tenant);
  const hit = await cache.get(key, "json");
  const parsed = Settings.safeParse(hit);
  // A cache entry that doesn't parse (an older shape, say) is ignored, not trusted.
  if (parsed.success) return { settings: parsed.data, cached: true };

  const settings = await data.run((query) => readFromDatabase(query, tenant.orgId));
  await cache.put(key, JSON.stringify(settings), { expirationTtl: CACHE_SECONDS });
  return { settings, cached: false };
}

export type SettingsChange = Partial<Omit<Settings, "updated_at">>;

/**
 * Saves the changes in Neon (creating the company's row the first time), then
 * deletes the cached copy so the next read loads the new values. The write
 * happens first: if it fails, the cache still matches the database.
 */
export async function updateSettings(
  cache: KVNamespace,
  data: TenantData,
  tenant: Pick<Tenant, "orgId" | "userId">,
  change: SettingsChange,
): Promise<Settings> {
  const settings = await data.run(
    async (query) => {
      // A value left out keeps what the company had (or the default).
      await query(
        `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
         VALUES ($1, coalesce($2, $5), coalesce($3::smallint, $6::smallint), coalesce($4::numeric, $7::numeric), $8)
         ON CONFLICT (org_id) DO UPDATE SET
           currency = coalesce($2, company_settings.currency),
           fiscal_year_start_month = coalesce($3::smallint, company_settings.fiscal_year_start_month),
           sales_threshold = coalesce($4::numeric, company_settings.sales_threshold),
           updated_at = now(),
           updated_by = $8`,
        [
          tenant.orgId,
          change.currency ?? null,
          change.fiscal_year_start_month ?? null,
          change.sales_threshold ?? null,
          DEFAULT_SETTINGS.currency,
          DEFAULT_SETTINGS.fiscal_year_start_month,
          DEFAULT_SETTINGS.sales_threshold,
          tenant.userId,
        ],
      );
      return readFromDatabase(query, tenant.orgId);
    },
    { write: true },
  );
  // KV is eventually consistent: another Cloudflare location may serve the
  // old copy for up to a minute. Settings can live with that; balances couldn't.
  await cache.delete(settingsKey(tenant));
  return settings;
}
