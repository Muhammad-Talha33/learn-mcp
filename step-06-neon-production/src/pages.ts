import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { Auth } from "./auth";

// Better Auth ships no screens, so these are ours: a sign-in page (which also
// creates accounts) and a consent page. They are plain server-rendered HTML
// with a few lines of script; no framework is needed for two forms.
//
// When Claude or ChatGPT starts a sign-in, Better Auth sends the browser here
// with a signed copy of the OAuth request in the query string. The pages hand
// that back as `oauth_query`, and Better Auth checks the signature before it
// continues, so the page can't change what the client asked for.

const STYLE = `
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin-top: 0.8rem; font-size: 0.9rem; }
  input { width: 100%; padding: 0.5rem; box-sizing: border-box; font-size: 1rem; }
  button { margin-top: 1rem; padding: 0.55rem 1rem; font-size: 1rem; cursor: pointer; }
  .muted { color: #59636e; font-size: 0.9rem; }
  .error { color: #d1242f; min-height: 1.2rem; }
  code { word-break: break-all; }
`;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function page(title: string, body: string, script: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Stockroom</title>
<style>${STYLE}</style>
</head>
<body>
${body}
<script>${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Only our own inline script and same-origin requests, and no framing
      // (stops another site hiding this page in an iframe to trick a click).
      "content-security-policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

// Shared by both pages: POST JSON to a Better Auth endpoint with the signed
// OAuth query, then follow the redirect Better Auth sends back.
const POST_AND_FOLLOW = `
async function postAndFollow(path, body) {
  const oauthQuery = location.search.slice(1);
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(oauthQuery ? { ...body, oauth_query: oauthQuery } : body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || data.error_description || "Something went wrong. Try again.");
  if (data.url) { location.href = data.url; return true; }
  return false;
}
`;

/** GET /sign-in: sign in, or create an account, then continue the OAuth flow. */
export function signInPage(): Response {
  const body = `
<h1>Sign in to Stockroom</h1>
<p class="muted">Sign in to connect your Stockroom sales data to Claude or ChatGPT.</p>
<form id="form">
  <label id="name-label" hidden>Your name <input id="name" autocomplete="name"></label>
  <label>Email <input id="email" type="email" autocomplete="email" required></label>
  <label>Password <input id="password" type="password" autocomplete="current-password" minlength="12" required></label>
  <p class="error" id="error" role="alert"></p>
  <button type="submit" id="submit">Sign in</button>
</form>
<p class="muted"><a href="#" id="toggle">New here? Create an account</a></p>`;

  const script = `${POST_AND_FOLLOW}
let creating = false;
const $ = (id) => document.getElementById(id);
$("toggle").addEventListener("click", (event) => {
  event.preventDefault();
  creating = !creating;
  $("name-label").hidden = !creating;
  $("name").required = creating;
  $("submit").textContent = creating ? "Create account" : "Sign in";
  $("password").autocomplete = creating ? "new-password" : "current-password";
  $("toggle").textContent = creating ? "Already have an account? Sign in" : "New here? Create an account";
});
$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("error").textContent = "";
  $("submit").disabled = true;
  try {
    const credentials = { email: $("email").value, password: $("password").value };
    const followed = creating
      ? await postAndFollow("/api/auth/sign-up/email", { ...credentials, name: $("name").value })
      : await postAndFollow("/api/auth/sign-in/email", credentials);
    if (!followed) document.body.innerHTML = "<h1>You're signed in</h1><p>You can close this tab.</p>";
  } catch (error) {
    $("error").textContent = error.message;
  } finally {
    $("submit").disabled = false;
  }
});`;
  return page("Sign in", body, script);
}

/**
 * GET /consent: shows which app is asking and where the code will go, then
 * accepts or denies. Better Auth only sends a signed-in user here.
 */
export async function consentPage(request: Request, auth: Auth, secret: string): Promise<Response> {
  const url = new URL(request.url);
  const oauthQuery = url.search.slice(1);
  const params = url.searchParams;

  // Refuse a query that Better Auth didn't sign, or that has expired.
  if (!(await verifyOAuthQueryParams(oauthQuery, secret))) {
    return page("Sign-in expired", "<h1>This sign-in link has expired</h1><p>Start again from Claude or ChatGPT.</p>", "");
  }
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return page("Signed out", "<h1>You're signed out</h1><p>Start again from Claude or ChatGPT.</p>", "");
  }

  const clientId = params.get("client_id") ?? "";
  const client = await auth.api
    .getOAuthClientPublic({ query: { client_id: clientId }, headers: request.headers })
    .catch(() => null);
  const clientName = client?.client_name ?? clientId;

  // Show the user where the code will be sent, so a look-alike app is easy to spot.
  let redirectHost = "unknown";
  try {
    redirectHost = new URL(params.get("redirect_uri") ?? "").host;
  } catch {
    // Leave it as "unknown"; Better Auth already checked the URI itself.
  }
  const scopes = (params.get("scope") ?? "").split(" ").filter(Boolean);

  const body = `
<h1>Allow ${escapeHtml(clientName)}?</h1>
<p><strong>${escapeHtml(clientName)}</strong> wants to read your company's Stockroom sales data as
<strong>${escapeHtml(session.user.email)}</strong>.</p>
<p class="muted">After you allow it, you'll be sent back to <code>${escapeHtml(redirectHost)}</code>.</p>
${scopes.length ? `<p class="muted">Permissions: ${scopes.map((s) => `<code>${escapeHtml(s)}</code>`).join(", ")}</p>` : ""}
<p class="error" id="error" role="alert"></p>
<button id="allow">Allow</button> <button id="deny">Deny</button>`;

  const script = `${POST_AND_FOLLOW}
async function answer(accept) {
  document.getElementById("error").textContent = "";
  try {
    await postAndFollow("/api/auth/oauth2/consent", { accept });
  } catch (error) {
    document.getElementById("error").textContent = error.message;
  }
}
document.getElementById("allow").addEventListener("click", () => answer(true));
document.getElementById("deny").addEventListener("click", () => answer(false));`;
  return page("Allow access", body, script);
}
