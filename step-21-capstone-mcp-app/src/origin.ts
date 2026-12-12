// The Origin check on /mcp (step 16, book lesson 17.8).
//
// A browser always sends Origin on a cross-site request, and a page can't
// fake it. So a request with an Origin must come from a site we expect:
// this server itself, Claude, ChatGPT, or a tool running on the developer's
// own machine (the MCP Inspector on localhost). Anything else is refused
// before the token is even looked at. A request with no Origin (Claude's and
// ChatGPT's servers, curl, the tests) is judged by its token alone.

const TRUSTED_SITES = ["claude.ai", "claude.com", "chatgpt.com", "openai.com"];
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

export function allowedOrigin(origin: string | null, serverUrl: string): boolean {
  if (origin === null) return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    // "null" (a sandboxed frame or a file) and anything unparseable.
    return false;
  }
  if (url.origin === new URL(serverUrl).origin) return true;
  if (LOCAL_HOSTS.includes(url.hostname)) return url.protocol === "http:" || url.protocol === "https:";
  if (url.protocol !== "https:") return false;
  return TRUSTED_SITES.some((site) => url.hostname === site || url.hostname.endsWith(`.${site}`));
}
