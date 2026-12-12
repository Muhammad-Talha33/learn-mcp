// The OAuth scopes this server issues (step 16).
//
// Scopes say what one connection (one client, one token) may do for its user,
// whatever the user's role. The role, read from the database on every
// request, says what the person may do in the company. A call needs both:
// stockroom:write on the token AND, for admin tools, the admin role.
//
//   stockroom:read    every /mcp request (enforced by requireMcpAuth)
//   stockroom:write   every tool that can change something (src/guard.ts)

export const READ_SCOPE = "stockroom:read";
export const WRITE_SCOPE = "stockroom:write";

/** OpenID scopes Better Auth needs for sign-in, plus offline_access for refresh tokens. */
export const OIDC_SCOPES = ["openid", "profile", "email", "offline_access"] as const;

/** Everything the authorization server may grant. */
export const ALL_SCOPES = [...OIDC_SCOPES, READ_SCOPE, WRITE_SCOPE];

/** What a client is told to ask for when it has no token yet: read, write and refresh. */
export const CHALLENGE_SCOPES = [READ_SCOPE, WRITE_SCOPE, "offline_access"];
