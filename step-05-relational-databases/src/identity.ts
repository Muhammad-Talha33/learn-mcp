import type { AuthInfo } from "@modelcontextprotocol/server";
import { ORG_CLAIM } from "./auth";

// Who is calling, worked out once per request from the verified access token
// and the membership table, then handed to every tool, resource and prompt.
// No tool, resource or prompt ever takes a user or company id as input.

export type Role = "admin" | "member";

export interface Identity {
  /** The signed-in user (the token's `sub`). */
  userId: string;
  /** The company chosen when the client connected (the token's `org_id`). */
  orgId: string;
  /** The user's role in that company, read from the database on this request. */
  role: Role;
  /** The OAuth client that holds the token, such as Claude's or ChatGPT's id. */
  clientId: string;
}

/** The verified access-token claims that requireMcpAuth passes in. */
type Claims = Record<string, unknown>;

/** Why a valid token still can't be used. */
export class NoAccessError extends Error {}

/**
 * Builds the caller's identity from verified token claims. The token proves
 * who the user is and which company they chose; the role is looked up now, so
 * removing someone from the company, or demoting them, takes effect on their
 * next call rather than when the token expires.
 */
export async function resolveIdentity(claims: Claims, db: D1Database): Promise<Identity> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  // azp names the client the token was issued to (client_id as a fallback).
  const clientId = claims.azp ?? claims.client_id;
  if (typeof userId !== "string" || typeof orgId !== "string" || typeof clientId !== "string") {
    throw new NoAccessError("This token has no company. Disconnect and connect the server again.");
  }

  const membership = await db
    .prepare('SELECT role FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2')
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!membership) {
    throw new NoAccessError("You are no longer a member of this company.");
  }
  if (membership.role !== "admin" && membership.role !== "member") {
    // Only two roles exist in this step; anything else gets no access.
    throw new NoAccessError(`Your role "${membership.role}" has no access to this server.`);
  }
  return { userId, orgId, role: membership.role, clientId };
}

/**
 * The SDK's AuthInfo for a verified request. The identity rides in `extra`
 * and comes back out in identityFrom() when the server is built.
 */
export function toAuthInfo(token: string, claims: Claims, identity: Identity, resource: string): AuthInfo {
  return {
    token,
    clientId: identity.clientId,
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
    ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
    resource: new URL(resource),
    extra: { identity },
  };
}

/** Reads the identity back out of AuthInfo; undefined if the request wasn't verified. */
export function identityFrom(authInfo: AuthInfo | undefined): Identity | undefined {
  const identity = authInfo?.extra?.identity;
  return identity && typeof identity === "object" ? (identity as Identity) : undefined;
}
