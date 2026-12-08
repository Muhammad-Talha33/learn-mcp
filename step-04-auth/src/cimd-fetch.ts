import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// With CIMD, a client's id is the HTTPS URL of a small JSON document that
// describes it, and our auth server fetches that document. Fetching URLs that
// strangers choose is risky (it can be pointed at internal addresses), so
// Better Auth asks each runtime for its own safe transport. Its built-in one
// uses Node's DNS and sockets, which Workers don't have.
//
// On Workers we can't pin DNS, so we do something stricter: we only fetch from
// a short list of client documents we trust (on public sites we chose).
// Workers can't reach private networks anyway.

// The exact client_ids we accept, as seen in the live logs on 2026-12-07.
// Claude doesn't publish its URL; ChatGPT's is in OpenAI's docs. A new client
// (or a changed URL) is refused until it is added here.
export const ALLOWED_CIMD_CLIENT_IDS: ReadonlySet<string> = new Set([
  "https://claude.ai/oauth/mcp-oauth-client-metadata",
  "https://chatgpt.com/oauth/client.json",
]);

// The sites those documents live on. The fetcher (below) only connects to
// these, as a second fence: Better Auth uses the same fetcher for a client's
// jwks_uri, which must be on the client's own site.
const ALLOWED_CIMD_ORIGINS: ReadonlySet<string> = new Set(
  [...ALLOWED_CIMD_CLIENT_IDS].map((id) => new URL(id).origin),
);

/** True when a client_id is exactly one of the CIMD documents we accept. */
export function isAllowedCimdClientId(clientIdUrl: string): boolean {
  return ALLOWED_CIMD_CLIENT_IDS.has(clientIdUrl);
}

// Better Auth also enforces its own 5-second timeout and 5 KB size limit.
const TIMEOUT_MS = 5_000;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Fetches a CIMD client's metadata (or its jwks_uri) on Workers.
 *
 * - HTTPS GET or HEAD only, and only on an allowed site.
 * - Never follows a redirect: a 3xx comes back to Better Auth unfollowed,
 *   which treats it as a failure. A redirect could otherwise send us to a
 *   site that isn't on the list.
 * - 304 Not Modified is not a redirect. Better Auth revalidates a cached
 *   document with If-None-Match, and a 304 means "your copy is still good",
 *   so it passes through.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.protocol !== "https:") throw new TypeError("CIMD fetch requires an HTTPS URL");
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw new TypeError("CIMD fetch supports only GET and HEAD");
  }
  if (!ALLOWED_CIMD_ORIGINS.has(url.origin) || url.port !== "") {
    throw new TypeError(`CIMD fetch refused: ${url.origin} is not an allowed client site`);
  }

  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const response = await fetch(request, { redirect: "manual", signal });

  if (REDIRECT_STATUSES.has(response.status)) {
    // Hand the redirect back unfollowed, without its body.
    return new Response(null, { status: response.status, headers: response.headers });
  }
  return response;
};
