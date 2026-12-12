import type { AuthInfo } from "@modelcontextprotocol/server";
import { ORG_CLAIM } from "./auth";

// The tenant module: who is calling, for which company, and with which role,
// worked out ONCE per request from the verified access token
// and the database, then handed to every tool, resource and prompt.
//
//   - The company comes only from the token's org_id claim. The user picks it
//     when they connect (src/auth.ts), and a token speaks for that one company
//     for its whole life. No tool, resource or prompt ever takes a company or
//     user id as input, and no tool switches company: to work in another one,
//     the user reconnects and picks it.
//   - Membership and role are read from the database on every request, so a
//     removed member or a demoted admin loses access on their next call, not
//     when their token runs out. Membership decides WHICH company's data a call
//     may touch; the role decides WHAT the call may do there.
//   - Stockroom Inventory's three roles (step 21):
//       admin    the company's owner: everything a manager can do, plus
//                members and settings;
//       manager  approves purchase orders and edits suppliers, products and
//                reorder rules;
//       staff    views stock, records stock movements, and drafts and
//                submits purchase orders.
//
// Everything else a later step stores or sends for a company is named with
// the helpers at the bottom: tenantKey() for KV keys and caches,
// tenantObjectName() for Durable Objects, and a TenantEnvelope for queue
// messages, Workflow runs, tasks and events.

export const ROLES = ["admin", "manager", "staff"] as const;
export type Role = (typeof ROLES)[number];

const isRole = (value: unknown): value is Role => typeof value === "string" && (ROLES as readonly string[]).includes(value);

/** A manager or the admin: who may approve orders and edit suppliers, products and reorder rules. */
export const canManage = (role: Role | null | undefined): boolean => role === "admin" || role === "manager";

export interface Tenant {
  /** The company chosen when the client connected (the token's org_id). */
  orgId: string;
  /** The signed-in user (the token's sub). */
  userId: string;
  /** The user's role in that company, read from the database on this request. */
  role: Role;
  /** The OAuth client that holds the token, such as Claude's or ChatGPT's id. */
  clientId: string;
  /**
   * The scopes the token was granted (step 16): stockroom:read for every call,
   * and stockroom:write as well for tools that change something. The role says
   * what the person may do in this company; the scopes say what this one
   * connection may do for them. A call needs both.
   */
  scopes: string[];
  /** A fresh id for this request, carried into logs and background work. */
  requestId: string;
}

/** The verified access-token claims that requireMcpAuth passes in. */
type Claims = Record<string, unknown>;

/** Why a valid token still can't be used (answered with a 403). */
export class NoAccessError extends Error {
  // Logs and traces record the class name (step 17), so it must be set.
  override name = "NoAccessError";
}

/**
 * Resolves the tenant for one request: the token says who and which company;
 * the database says whether they still belong there, and as what. One D1
 * query, so it stays cheap.
 */
export async function resolveTenant(claims: Claims, authDb: D1Database, requestId: string): Promise<Tenant> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  // azp names the client the token was issued to (client_id as a fallback).
  const clientId = claims.azp ?? claims.client_id;
  if (typeof userId !== "string" || typeof orgId !== "string" || typeof clientId !== "string" || !orgId) {
    throw new NoAccessError("This token has no company. Disconnect and connect the server again.");
  }

  const row = await authDb
    .prepare(
      `SELECT m."role" AS role FROM "member" m
       WHERE m."userId" = ?1 AND m."organizationId" = ?2
       LIMIT 1`,
    )
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) {
    throw new NoAccessError("You are no longer a member of this company. Ask one of its admins, or reconnect and pick another company.");
  }
  if (!isRole(row.role)) {
    // Only three roles exist in this server; anything else gets no access.
    throw new NoAccessError(`Your role "${row.role}" has no access to this server.`);
  }
  return {
    orgId,
    userId,
    role: row.role,
    clientId,
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
    requestId,
  };
}

/**
 * The SDK's AuthInfo for a verified request. The tenant rides in `extra` and
 * comes back out in tenantFrom() when the server is built.
 */
export function toAuthInfo(claims: Claims, tenant: Tenant, resource: string): AuthInfo {
  return {
    // Step 16: no token passthrough. The user's access token was made for this
    // server alone (its audience is our /mcp URL), so nothing after the check
    // in index.ts gets it: the field is left empty, and no tool, queue message,
    // Workflow or webhook can send it anywhere. Calls to other services use
    // this server's own credentials (bindings and its own secrets).
    token: "",
    clientId: tenant.clientId,
    scopes: tenant.scopes,
    ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
    resource: new URL(resource),
    extra: { tenant },
  };
}

/** Reads the tenant back out of AuthInfo; undefined if the request wasn't verified. */
export function tenantFrom(authInfo: AuthInfo | undefined): Tenant | undefined {
  const tenant = authInfo?.extra?.tenant;
  return tenant && typeof tenant === "object" ? (tenant as Tenant) : undefined;
}

// ---------------------------------------------------------------------------
// Tenant-scoped names. Every key, object name and message a later step makes
// for a company starts with that company, so two companies can never share an
// entry, and nobody builds one by hand.

/** Ids and key parts: letters, digits, _ . and - only. No colon, so a part can't fake another company's prefix. */
const SAFE_PART = /^[A-Za-z0-9_.-]{1,128}$/;

function checkPart(part: string, what: string): string {
  if (!SAFE_PART.test(part)) throw new Error(`${what} can't be used in a tenant-scoped name`);
  return part;
}

/** A Workers KV key (or cache key) for the company: org:<orgId>:<part>:<part>... */
/**
 * The start of every company-scoped KV key and object name. Exported only for
 * code that must list keys across companies (the events sweeper); everything
 * else builds names with tenantKey() or tenantObjectName(). ARCHITECTURE.md
 * rule 4: no other file spells this prefix.
 */
export const TENANT_KEY_PREFIX = "org:";

export function tenantKey(tenant: Pick<Tenant, "orgId">, ...parts: string[]): string {
  if (!parts.length) throw new Error("tenantKey needs at least one part after the company");
  return ["org", checkPart(tenant.orgId, "The company id"), ...parts.map((p) => checkPart(p, "A key part"))].join(":");
}

/**
 * A Durable Object name (step 11): org:<orgId>:user:<userId> for state that
 * belongs to one person in one company, or org:<orgId> for company-wide state.
 * Built from the verified tenant, never from tool input.
 */
export function tenantObjectName(tenant: Pick<Tenant, "orgId"> & { userId?: string }, scope: "user" | "company" = "user"): string {
  const org = `org:${checkPart(tenant.orgId, "The company id")}`;
  // A company-wide object needs no user.
  return scope === "company" ? org : `${org}:user:${checkPart(tenant.userId ?? "", "The user id")}`;
}

/**
 * What every queue message, Workflow run, task and event carries (steps 12 to
 * 15). The handler re-checks the user's membership and role from it before
 * touching data, because rights can change after the work starts.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

/** The envelope for work started by this request. */
export function envelopeFor(tenant: Pick<Tenant, "orgId" | "userId" | "requestId">): TenantEnvelope {
  return { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId };
}

/** Whether the envelope's user may still act in the company, right now. */
export interface EnvelopeCheck {
  /** The user's current role in the company, or null if they are no longer a member. */
  role: Role | null;
}

/**
 * Background work re-checks its envelope before each consequential action
 * (step 12 on), because the person who started it may have been removed or
 * demoted since. Reads the same D1 table as resolveTenant(), now: the user's
 * current membership and role.
 * The company and user come only from the envelope, which the server wrote
 * from a verified token; never from the work's own data.
 */
export async function checkEnvelope(envelope: TenantEnvelope, authDb: D1Database): Promise<EnvelopeCheck> {
  const row = await authDb
    .prepare(
      `SELECT m."role" AS role FROM "member" m WHERE m."userId" = ?2 AND m."organizationId" = ?1 LIMIT 1`,
    )
    .bind(envelope.orgId, envelope.userId)
    .first<{ role: string }>();
  return { role: isRole(row?.role) ? row.role : null };
}

/** Log fields for this request: the company first, as every log line needs. */
export function logFields(tenant: Pick<Tenant, "orgId" | "requestId">): { org: string; requestId: string } {
  return { org: tenant.orgId, requestId: tenant.requestId };
}
