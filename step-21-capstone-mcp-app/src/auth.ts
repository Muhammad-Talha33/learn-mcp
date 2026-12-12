import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { adminAc, memberAc } from "better-auth/plugins/organization/access";
import { fetchClientMetadataResource, isAllowedCimdClientId } from "./cimd-fetch";
import { isAllowedRedirectUri } from "./redirect-allowlist";
import { ALL_SCOPES } from "./scopes";

// Better Auth is two things in this Worker: the sign-in system (users,
// passwords, sessions, companies) and the OAuth authorization server that
// Claude and ChatGPT talk to when they add the connector. Everything it stores
// goes in the AUTH_DB D1 database.

/**
 * Characters that hide or reorder text: control characters, bidirectional
 * overrides and isolates, and zero-width characters. A name holding them can
 * look harmless to a person while a model reads something else.
 */
const HIDDEN_CHARACTERS = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁤⁦-⁩﻿]/;

/** Step 16: the rule for display names. Throws a 400 that Better Auth shows to the person signing up. */
export function checkDisplayName(name: unknown): void {
  const ok = typeof name === "string" && name.trim().length >= 1 && name.length <= 100 && !HIDDEN_CHARACTERS.test(name);
  if (!ok) {
    throw new APIError("BAD_REQUEST", {
      message: "Your name must be 1 to 100 characters, with no hidden or control characters.",
    });
  }
}

/** The URL clients connect to. Tokens are bound to it (their `aud`). */
export function mcpResourceUrl(env: Env): string {
  return `${env.BETTER_AUTH_URL}/mcp`;
}

/**
 * The table holding this environment's token-signing keys, from AUTH_KEY_TABLE
 * (environments.ts). Only the known tables are accepted: anything else stops
 * here with a clear error, instead of signing with a key that belongs to
 * another environment. Kept in step with SIGNING_KEY_TABLES there.
 */
const SIGNING_KEY_TABLES = new Set(["jwks", "jwks_staging", "jwks_dev"]);
export function signingKeyTable(env: Pick<Env, "AUTH_KEY_TABLE">): string {
  const table = env.AUTH_KEY_TABLE;
  if (!SIGNING_KEY_TABLES.has(table)) {
    throw new Error(`AUTH_KEY_TABLE must be one of ${[...SIGNING_KEY_TABLES].join(", ")}; got "${table}".`);
  }
  return table;
}

/** The claim in every access token that names the company chosen at sign-in. */
export const ORG_CLAIM = "org_id";

/** Every company the user belongs to, oldest membership first. */
export async function companiesOf(db: D1Database, userId: string): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT "organizationId" AS org FROM "member" WHERE "userId" = ?1 ORDER BY "createdAt"`)
    .bind(userId)
    .all<{ org: string }>();
  return results.map((row) => row.org);
}

function activeOrgOf(session: Record<string, unknown>): string | null {
  const value = session.activeOrganizationId;
  return typeof value === "string" && value ? value : null;
}

// Built per request from the request's env (see index.ts). The instance holds
// no data between requests: everything lives in D1.
export function createAuth(env: Env) {
  const auth = betterAuth({
    // The public URL of this Worker. Better Auth uses it as the token issuer,
    // in the discovery metadata, and to check the Origin of form posts.
    baseURL: env.BETTER_AUTH_URL,
    // Signs cookies and the OAuth query passed between our pages. A Worker
    // secret in production, .dev.vars locally.
    secret: env.BETTER_AUTH_SECRET,
    // D1, passed straight in. Better Auth detects the binding (native since
    // 1.5); D1 has no interactive transactions, so it uses batch() instead.
    database: env.AUTH_DB,

    // Email and password is our only sign-in method. There is no email sender
    // yet, so addresses aren't verified; Better Auth hashes passwords with scrypt.
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
    },

    // Turns off Better Auth's /token endpoint, which hands a session JWT to the
    // browser. Those JWTs use the same signing keys as OAuth access tokens, so
    // with it on, a browser session could mint something that looks like one.
    disabledPaths: ["/token"],

    // Rate limits are counted in D1, not in the Worker's memory, so every copy
    // of the Worker sees the same counts.
    rateLimit: {
      enabled: true,
      storage: "database",
    },

    advanced: {
      // Workers see the caller's IP in this header. Rate limits key on it.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    databaseHooks: {
      // Step 16: a display name is text an outsider writes and other people's
      // tools show (list_company_members), so check it once, here, before it
      // is stored: not too long, and none of the invisible characters used to
      // hide text from a person while a model still reads it.
      user: {
        create: {
          before: async (user) => {
            checkDisplayName(user.name);
          },
        },
        update: {
          before: async (user) => {
            if (typeof user.name === "string") checkDisplayName(user.name);
          },
        },
      },
      session: {
        create: {
          // Every user belongs to a company, and every session starts in one,
          // so the OAuth flow always has a company to put in the token.
          // On a user's first sign-in (sign-up signs them in), they have none
          // yet, so we create a personal company with them as its admin. Later
          // sessions start in the first company they joined; someone in more
          // than one picks on /select-company before consent.
          before: async (session, ctx) => {
            if (!ctx) return;
            const [membership] = await ctx.context.adapter.findMany<{ organizationId: string }>({
              model: "member",
              where: [{ field: "userId", value: session.userId }],
              sortBy: { field: "createdAt", direction: "asc" },
              limit: 1,
            });
            let orgId = membership?.organizationId;
            if (!orgId) {
              const user = await ctx.context.internalAdapter.findUserById(session.userId);
              const company = await auth.api.createOrganization({
                body: {
                  name: `${user?.name || user?.email || "My"}'s company`,
                  slug: `personal-${session.userId.toLowerCase()}`,
                  userId: session.userId,
                },
              });
              orgId = company?.id;
            }
            return { data: { ...session, activeOrganizationId: orgId ?? null } };
          },
        },
      },
    },

    hooks: {
      // Dynamic Client Registration is open (the MCP Inspector needs it), so
      // check what a client asks for before Better Auth stores it. A client
      // whose redirect URIs aren't all on our list is refused, so DCR can't be
      // used to get around the CIMD allowlist.
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/oauth2/register") return;
        const body: unknown = ctx.body;
        const redirectUris =
          typeof body === "object" && body !== null && "redirect_uris" in body
            ? (body as { redirect_uris: unknown }).redirect_uris
            : undefined;
        const ok =
          Array.isArray(redirectUris) &&
          redirectUris.length > 0 &&
          redirectUris.every((uri) => typeof uri === "string" && isAllowedRedirectUri(uri));
        if (!ok) {
          throw new APIError("BAD_REQUEST", {
            error: "invalid_redirect_uri",
            error_description:
              "This server only accepts loopback, Claude and ChatGPT redirect URIs.",
          });
        }
      }),
    },

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys at
      // /api/auth/jwks, so /mcp can check a token without a database lookup.
      // disableSettingJwtHeader stops Better Auth adding a session JWT to
      // every session response, for the same reason as /token above.
      // The keys live in this environment's own table (signingKeyTable):
      // staging and production share the D1, and each key's private half is
      // encrypted with its own Worker's BETTER_AUTH_SECRET.
      jwt({ disableSettingJwtHeader: true, schema: { jwks: { modelName: signingKeyTable(env) } } }),

      // Companies (tenants) and roles. Stockroom Inventory has three roles
      // (src/tenant.ts): admin, manager and staff. The plugin's default
      // creator role is "owner", so creatorRole makes the creator an admin.
      // Inside Better Auth, only the admin manages the company and its
      // members; manager and staff differ only in what our own tools let
      // them do, so both get the plugin's plain member rights.
      organization({
        roles: { admin: adminAc, manager: memberAc, staff: memberAc },
        creatorRole: "admin",
        // Companies are created for users (above), not by them, for now.
        allowUserToCreateOrganization: false,
        // Invitations are accepted by a signed-in user whose email matches.
        // This server can't send email, so addresses aren't verified: the
        // invitation link (an unguessable id) is what proves it reached the
        // right person. Stated here, rather than left to the default, because
        // it is a decision (see TENANCY.md, "Invitations").
        requireEmailVerificationOnInvitation: false,
      }),

      // The OAuth 2.1 authorization server, set up for MCP. It serves the
      // discovery documents, /oauth2/authorize, /oauth2/token and the
      // optional /oauth2/register, and binds every token to our /mcp URL.
      mcp({
        // RFC 8707 resource: the token's audience, and the `resource` in the
        // protected resource metadata. It must equal the URL users paste into
        // Claude or ChatGPT.
        resource: mcpResourceUrl(env),
        // Step 16: the scopes this server issues (src/scopes.ts). Registered
        // clients may ask for any of them; the user sees them on the consent
        // page. Tokens last an hour (Better Auth's default, stated here
        // because it is a security decision): a stolen token is useful for at
        // most that long, and removal from a company takes effect at once
        // anyway, because membership is re-read on every request.
        scopes: ALL_SCOPES,
        accessTokenExpiresIn: 3600,
        // Our own pages (see pages.ts). Better Auth ships no UI.
        loginPage: "/sign-in",
        consentPage: "/consent",
        // The DCR fallback the spec still allows. Claude and ChatGPT use CIMD
        // when we advertise it; the MCP Inspector registers itself. Open
        // registration also makes discovery list "none" (public clients) as a
        // token auth method, which Claude needs before it will use CIMD.
        // Only grants that act for a signed-in user. Better Auth's default also
        // allows client_credentials, which issues tokens with no user behind
        // them; this server has no use for those, so it isn't offered at all.
        grantTypes: ["authorization_code", "refresh_token"],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // A registering client that doesn't say what kind it is counts as a
        // native app when its redirect is http on localhost or 127.0.0.1 (the
        // MCP Inspector, Claude Code), and as a web app otherwise, which must
        // use https. Without this, "web" is assumed and localhost is refused.
        clientRegistrationDefaultApplicationType: "infer",
        // Checked on every authorize request, for every kind of client: the
        // URI must match what the client registered (Better Auth's own check)
        // and also be on our list.
        validateRedirectUri: (uri, _registered, defaultResult) =>
          defaultResult && isAllowedRedirectUri(uri),
        // Consent, and so the token, is tied to one company: the one active in
        // the session. Someone in more than one company picks it on our
        // /select-company page, which sets it active and comes back through
        // /oauth2/continue. The company is chosen once, here, and lives in the
        // token; there is no switch-company tool (reconnect to change it).
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ session, isContinuation }) => {
            const companies = await companiesOf(env.AUTH_DB, session.userId);
            const active = activeOrgOf(session);
            const activeIsMine = active !== null && companies.includes(active);
            // Back from the picker. The browser chose to send that request, so
            // it proves nothing: continue only if the session now names a
            // company this user really belongs to. (Returning true here every
            // time would send the user round the picker for ever.)
            if (isContinuation) return !activeIsMine;
            // First pass: ask whenever there is a real choice to make.
            return companies.length > 1 || !activeIsMine;
          },
          consentReferenceId: async ({ session }) => {
            const companies = await companiesOf(env.AUTH_DB, session.userId);
            const active = activeOrgOf(session);
            if (active !== null && companies.includes(active)) return active;
            // A session whose company the user has since left: fall back only
            // when there is no choice to make.
            if (companies.length === 1) return companies[0];
            throw new APIError("FORBIDDEN", {
              message: companies.length ? "Choose a company first." : "Your account has no company.",
            });
          },
        },
        // Puts the company into the token. The tenant is read from this
        // verified claim, never from a tool argument.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { [ORG_CLAIM]: referenceId } : {}),
      }),

      // Client ID Metadata Documents, the spec's preferred way for a client to
      // identify itself: its client_id is the URL of a JSON document we fetch.
      cimd({
        fetchClientMetadataResource,
        // MCP 2026-07-28 pins CIMD draft-00: client_name and redirect_uris
        // are required in the document.
        metadataProfile: "mcp-2026-07-28",
        // Only documents on the sites we trust, and log each one we see so
        // we can learn Claude's exact client_id.
        isMetadataDocumentUrlAllowed: (clientIdUrl) => {
          const allowed = isAllowedCimdClientId(clientIdUrl);
          console.log(JSON.stringify({ event: "cimd_client_id", clientIdUrl, allowed }));
          return allowed;
        },
      }),
    ],
  });
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
