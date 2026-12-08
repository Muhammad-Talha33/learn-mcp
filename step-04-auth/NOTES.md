Live URL: https://learn-mcp-step-04.mtalha-dev.workers.dev/mcp

# Step 04 notes: Auth with Better Auth and D1

## Setup decisions

- **compatibility_date is 2026-12-04, not the day the step was created (2026-12-07).** The pinned Wrangler 4.169.1 (workerd 1.20261127.1) supports dates only up to 2026-12-04. A later date makes the Vitest pool fail to start. This is the same choice as step 03, with no tooling upgrade.
- **This step has its own resources, so step 03 keeps working while it is graded:**
  - Worker `learn-mcp-step-04`.
  - KV namespace `learn-mcp-step-04-notes`, binding `NOTES`.
  - D1 database `learn-mcp-step-04-auth`, binding `AUTH_DB`. It holds auth data only: users, sessions, companies, members, OAuth clients and tokens, signing keys and rate limits.
- **Better Auth is pinned at 1.7.30, the newest stable release.** That covers `better-auth`, `@better-auth/mcp`, `@better-auth/cimd` and `@better-auth/oauth-provider`. I didn't use the 1.8 beta: it is not stable, and it checks access tokens differently (it requires `typ: at+jwt`).
- **D1 is passed straight to Better Auth (`database: env.AUTH_DB`), with no Kysely or Drizzle.** Better Auth has supported D1 natively since 1.5. D1 has no interactive transactions, so Better Auth uses `batch()` instead.
- **Schema:**
  - Better Auth's CLI generated `migrations/0001_better_auth.sql`, which has 16 tables. Because the CLI can't read D1, it runs against an empty in-memory SQLite database (`scripts/auth-schema.config.ts`).
  - The migration is applied with `wrangler d1 migrations apply`, to both the local and the remote database.
- **`BETTER_AUTH_URL` is a plain variable in `wrangler.jsonc`, because it isn't a secret.**
  - `.dev.vars` overrides it to `http://localhost:8787` for local dev.
  - `BETTER_AUTH_SECRET` is the only secret.

## How sign-in works

- **A call to `/mcp` with no token, or a bad one, gets a 401.**
  - Its `WWW-Authenticate: Bearer` header includes `resource_metadata` pointing to `/.well-known/oauth-protected-resource/mcp`. The path ends in `/mcp` because RFC 9728 puts the protected resource's own path after the well-known name, and the resource here is `<BETTER_AUTH_URL>/mcp`.
  - That is how Claude and ChatGPT find where to sign the user in.
  - It applies to every method, including GET for the change stream. The only exception is the browser's CORS preflight (OPTIONS), which never carries a token.
- **The token check (`requireMcpAuth`) covers:**
  - the signature, against our own keys, with no network call;
  - the issuer;
  - the audience, which must be this server's `/mcp` URL, so a token made for anything else is refused;
  - the expiry.
- **Where the user, company and role come from:**
  - **User:** the token's `sub`.
  - **Company:** the token's `org_id` claim. That is the company that was active in the session when the client connected. It is never a tool argument.
  - **Role:** looked up in the D1 `member` table on every request. A demotion therefore takes effect on the next call without a new token. A user removed from the company gets a 403 ("no longer a member"), not a 401.
- **Personal company:** on a user's first sign-in, a session hook creates a personal company with them as admin and makes it the active one. There is no company picker yet.
- **How each client registers:**
  - **ChatGPT** uses CIMD, with `https://chatgpt.com/oauth/client.json` as its client_id.
  - **Claude** uses CIMD, because our metadata lists `"none"` under `token_endpoint_auth_methods_supported` and supports S256 PKCE. Claude's exact client_id URL isn't published, so the server logs each CIMD client_id it receives (`cimd_client_id` in the Worker logs).
  - **MCP Inspector** uses Dynamic Client Registration (DCR), the fallback the spec still allows.
- **Screens:** the sign-in page (`/sign-in`, which also creates accounts) and the consent page (`/consent`) are our own, in `src/pages.ts`, because Better Auth ships no UI. The consent page shows the app's name, the user's email and the host the code will go to.

## Security decisions

- **CIMD allowlist:**
  - Better Auth only accepts two exact client_ids, taken from the live logs: `https://claude.ai/oauth/mcp-oauth-client-metadata` and `https://chatgpt.com/oauth/client.json`. Any other CIMD client, including another document on the same sites, is refused until it is added to the list.
  - Our Workers fetcher (`src/cimd-fetch.ts`) only connects to those two sites, allows HTTPS GET or HEAD only, and has a 5-second timeout.
  - It never follows a redirect, but it lets 304 Not Modified through, because Better Auth uses it to revalidate a cached document.
- **DCR redirect limit:**
  - A client can register only if every redirect URI is one of these:
    - a loopback address (`localhost`, `127.0.0.1` or `[::1]`, any port);
    - Claude's callback (`https://claude.ai/api/mcp/auth_callback`);
    - one of ChatGPT's callbacks (`/connector_platform_oauth_redirect` or `/connector/oauth/<id>`).
  - The same list is checked again on every authorize request (`validateRedirectUri`), for CIMD clients too.
- **Why the DCR limit stops a code going to an attacker:**
  - A sign-in code is only ever sent to its redirect URI.
  - Registering with Claude's or ChatGPT's callback sends the code to Claude or ChatGPT, not to whoever registered.
  - A loopback redirect keeps the code on the signed-in user's own machine.
  - So an attacker can't get a code without a redirect URI they control, and both checks refuse that.
- **`creatorRole: "admin"`:** the organization plugin's default creator role is "owner", but this step uses only admin and member, so a company's creator is stored as admin.
- **`allowUserToCreateOrganization: false`:** companies are created for users, at first sign-in, not by them through the API.
- **Browser JWTs off:** Better Auth's `/token` endpoint and the session JWT header are turned off, so a browser session can't get a JWT signed with the same keys as access tokens.

## Tenant isolation

- **Key format:** every note key is `org:<orgId>:user:<userId>:note:<noteId>`.
  - It is built in one helper, `notePrefix()` in `src/notes.ts`.
  - Every store function takes the owner, and `list_notes` asks KV for that prefix only.
  - The tools and the `note://` resources get the same owner from `src/server.ts`.
  - `summarize_notes` reads no data itself; it relies on the scoped tools and resources.
- **Another user's note looks like a missing note:** "No note has the id…" from the tools, "Resource not found" from `note://`. Nobody can tell the note exists.
- **Ids are checked:** `notePrefix()` refuses a company or user id containing `:`, so one owner's prefix can't be made to look like another's.
- **`list_company_members`:** checks the role read from the database on that request. A member gets "Forbidden (403): … only for company admins" with no member data, and a demoted admin is refused straight away. The tool only lists the caller's own company, taken from the token.
- **Isolation tests (`test/isolation.test.ts`)** use three users, each with a real OAuth token: Asma (admin), Bilal (a member of Asma's company) and Chen (admin of another company). They check that:
  - the note is stored under the exact key format;
  - Bilal and Chen can't get, list or delete Asma's note, and it's still there for her;
  - `note://` list and read are scoped the same way;
  - Bilal gets the 403-style error;
  - Asma sees herself and Bilal with their roles, but not Chen;
  - Chen sees only his own company.
- **Other auth tests (`test/mcp-auth.test.ts`)** cover:
  - the 401 and its header, a made-up token, and GET without a token;
  - `whoami` returning the role stored in D1;
  - a demotion showing on the next call;
  - a removed user getting a 403.

## Known limits

- **There is no email sender**, which means:
  - email addresses aren't verified;
  - there are no invitations, so a second person can't be added to a company through the app yet.
- **The tests add the member directly:** to make Bilal a member of Asma's company, they insert the membership into the test D1 database (`connectAsMemberOf` in `test/oauth.ts`) and set his session's active company.
- **No company picker:** a user connects with the session's active company, which today is always their personal one (created at first sign-in). A user in more than one company can't choose another one yet.
- **No `Access-Control-Allow-Origin` on the 401:** Better Auth's 401 sets `Access-Control-Expose-Headers: WWW-Authenticate` but not `Access-Control-Allow-Origin`, so a page in a browser can't read the 401 from another origin. This is fine for Claude, ChatGPT and the Inspector's default proxy mode, but not yet checked with the Inspector's "Direct" mode.

## Testing in Claude and ChatGPT

- Deployed: https://learn-mcp-step-04.mtalha-dev.workers.dev/mcp (secret set with `wrangler secret put`, remote D1 migrated first).
- **Claude (claude.ai, synced to Desktop):**
  - Signed up on my /sign-in page, approved on /consent, and Claude received a token.
  - Used CIMD. The logs show its client_id is `https://claude.ai/oauth/mcp-oauth-client-metadata` (not published in Claude's docs), callback `https://claude.ai/api/mcp/auth_callback`.
  - whoami → admin; list_company_members → only me; create_note and list_notes worked. Screenshots: claude.png, claude-2.png, claude-3.png, claude-4.png.
- **ChatGPT:**
  - Used CIMD with `https://chatgpt.com/oauth/client.json`, callback `https://chatgpt.com/connector_platform_oauth_redirect`.
  - It skipped the sign-in page (my browser already had a session) and went straight to consent.
  - Unlike Claude, it also fetched `/api/auth/.well-known/openid-configuration` and called `/api/auth/oauth2/userinfo` (my name and email, from the openid/email/profile scopes I allowed).
  - Same user, company, role and note as in Claude: the user, company and role are in D1 and the note is in KV, not in the Worker. Screenshot: chatgpt.png.
- **Second user** (separate Claude account, new email on my sign-in page): got a different user and company, saw no notes, and was the only member of their company. Asking for the first user's note by its exact id returned "No note has the id…", the same as a missing note. Screenshots: isolation.png, isolation-get-note.png.
- First sign-in attempt showed "User not found" in the logs: I tried to sign in before creating the account.

## Security review

What I checked, what I found and what I fixed (2026-12-08). The fixes were deployed as version 181cf2b3.

- **Token validation:**
  - Checked: `requireMcpAuth` verifies the signature against our own keys, the issuer (`<BETTER_AUTH_URL>/api/auth`), the audience (`<BETTER_AUTH_URL>/mcp`) and the expiry. A made-up token gets 401 `invalid_token`.
  - Checked: the role is re-read from D1 on every request. A demoted user is a member on the next call; a removed user gets 403.
  - Found: the server metadata advertised the `client_credentials` grant, which issues tokens with no user behind them.
  - Fixed: `grantTypes` is now `authorization_code` and `refresh_token` only. Discovery no longer lists `client_credentials`, and the token endpoint refuses it.
  - Fixed (test only): a token signed with our own keys but missing `sub` or `org_id` is refused at `/mcp` with 403 ("no company"), so even a token that passes the signature check can't be used without a user and a company.
  - Fixed (a weak test): the first `client_credentials` test used a made-up client_id, so the server refused it as "client not found", and the test would have passed even with the grant switched on. It now registers a real client and checks that the refusal is about the grant (`unsupported_grant_type` or `unauthorized_client`) and that no access token comes back. Lesson: a test must fail for the right reason.
  - Checked: no HTTP route hands out a signed JWT. `/api/auth/token` is disabled and `sign-jwt` is server-only; both return 404.
- **Redirect URIs:**
  - Checked: DCR refuses a registration unless every redirect URI is loopback, Claude's callback or one of ChatGPT's; the same list is checked on every authorize request. The tests cover near misses: query strings, look-alike hosts, extra path segments, `http` instead of `https`, and user info in the URL.
  - Checked: the live connections used `https://claude.ai/api/mcp/auth_callback` and `https://chatgpt.com/connector_platform_oauth_redirect`, both on the list.
- **CIMD:**
  - Found: the allowlist accepted any document on `claude.ai` or `chatgpt.com`.
  - Fixed: it now accepts only the two exact client_ids from the logs. The tests check both are allowed and that other documents on the same sites, a trailing slash, a query string, `http` and a non-default port are refused.
  - Checked live: after the redeploy (version 181cf2b3) I disconnected and reconnected both clients, and the logs showed both exact client_ids with `"allowed": true`. ChatGPT skipped the consent page the second time, because my earlier approval is stored in the `oauthConsent` table.
  - Checked: the fetcher hands back 301, 302, 303, 307 and 308 without following them (one request, `redirect: "manual"`, empty body), and passes 304 through with its ETag, with `If-None-Match` sent upstream. It refuses other sites, `http`, other ports and methods other than GET and HEAD without making a request. Each case has a test (`test/cimd-fetch.test.ts`).
- **Secret handling:**
  - Checked: `BETTER_AUTH_SECRET` is a Wrangler secret in production and in the git-ignored `.dev.vars` locally. `.dev.vars.example` has a placeholder, and the test secret in `vitest.config.ts` is a fake used only by tests.
  - Checked: the secret signs cookies and the OAuth query, and encrypts the private signing keys stored in D1 (Better Auth's default). Changing the secret would make those stored keys unreadable, so plan a secret change as a full sign-in again for everyone. I haven't tested what Better Auth does in that case.
  - Checked: no token or secret is logged. The only auth log line is the CIMD client_id and whether it was allowed.
- **CORS:**
  - Checked: `/mcp` answers with `Access-Control-Allow-Origin: *` (the MCP handler's default), and the handler refuses browser requests whose `Origin` is not localhost or this Worker's own host. Access uses a bearer token, not cookies, so `*` doesn't let another site act as a signed-in user.
  - Checked: `/api/auth` sends no CORS headers, so other sites' pages can't read its responses, and Better Auth checks the `Origin` of cookie-based POSTs (sign-in, sign-up, consent) against `BETTER_AUTH_URL`.
  - Checked: the sign-in and consent pages can't be framed (`frame-ancestors 'none'`, `X-Frame-Options: DENY`) and only run their own inline script.
  - Not changed: the 401 has no `Access-Control-Allow-Origin` (see Known limits).
- **Not fixed, noted:**
  - Sign-up is open to anyone, and its error shows whether an email is already registered. Each new account gets only its own empty company. Revisit in Step 16 (security hardening).
  - DCR is open, so anyone can register clients (with allowed redirect URIs only). Registrations are rate-limited per IP but not capped. Revisit in Step 16 (security hardening).
  - Access tokens last 1 hour (Better Auth's default). Removal and demotion still take effect on the next call, because the role is read from D1 every time. Revisit in Step 16 (security hardening).

## Project defence

https://drive.google.com/file/d/1A2-QA8gAOmiQgRPTZPlgAFk65yraw8yq/view?usp=sharing

## Reflection

- **What I learned:** how an MCP server becomes an OAuth-protected resource: a 401 that points clients to the metadata, CIMD for Claude and ChatGPT with DCR as the fallback, and a company taken from the verified token while the role is read from the database on every call.
- **What was hard and how I got past it:** Claude's CIMD client_id isn't published, so I allowed the whole site at first, logged every client_id, then narrowed the list to the exact URLs once the live logs showed them. A weak test also passed for the wrong reason, which taught me to check why a test passes, not just that it does.
- **What I will learn next on my own:** how to send email from a Worker, so I can add email verification and real invitations instead of adding members straight into the database in tests.
