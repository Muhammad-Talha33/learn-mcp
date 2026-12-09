// The only places a sign-in code may be sent. A code goes to its redirect URI
// and nowhere else, so an attacker who can't use a redirect URI they control
// can't steal one. This one list is checked twice: when a client registers
// itself through Dynamic Client Registration, and on every authorize request
// (CIMD clients included), so neither path can get around the other.

// Claude (claude.ai, Claude Desktop and mobile share this callback).
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

// ChatGPT uses this fixed callback when the authorization server supports
// RFC 9207 issuer identification, and a per-connector callback otherwise:
// https://developers.openai.com/apps-sdk/build/auth
const CHATGPT_FIXED_CALLBACK = "https://chatgpt.com/connector_platform_oauth_redirect";
const CHATGPT_CALLBACK_PREFIX = "https://chatgpt.com/connector/oauth/";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * True when `uri` is a redirect URI this server will send a sign-in code to:
 * a loopback address on any port (the MCP Inspector, Claude Code), Claude's
 * callback, or one of ChatGPT's callbacks.
 */
export function isAllowedRedirectUri(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  // No credentials or fragments in any redirect URI (RFC 6749 section 3.1.2).
  if (url.username !== "" || url.password !== "" || url.hash !== "") return false;

  // A code sent to a loopback address stays on the signed-in user's own
  // machine, so any port and path is fine there. Plain http is fine too,
  // because the traffic never leaves the machine.
  if ((url.protocol === "http:" || url.protocol === "https:") && LOOPBACK_HOSTS.has(url.hostname)) {
    return true;
  }

  if (url.protocol !== "https:" || url.port !== "" || url.search !== "") return false;
  const exact = `${url.origin}${url.pathname}`;
  if (exact === CLAUDE_CALLBACK || exact === CHATGPT_FIXED_CALLBACK) return true;

  // The per-connector form is the prefix plus one path segment (the callback id).
  if (exact.startsWith(CHATGPT_CALLBACK_PREFIX)) {
    const callbackId = exact.slice(CHATGPT_CALLBACK_PREFIX.length);
    return /^[A-Za-z0-9_-]+$/.test(callbackId);
  }
  return false;
}
