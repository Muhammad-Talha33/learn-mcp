import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { Auth } from "./auth";

// Better Auth ships no screens, so these are ours: a sign-in page (which also
// creates accounts), a company picker, a consent page and an invitation page.
// They are plain server-rendered HTML with a few lines of script; no framework
// is needed for a handful of forms.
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

// The sign-in / create-account form, used by /sign-in and by /invitation.
// `whenDone` is script that runs if Better Auth didn't send a redirect.
function credentialsForm(whenDone: string): { body: string; script: string } {
  const body = `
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
    if (!followed) { ${whenDone} }
  } catch (error) {
    $("error").textContent = error.message;
  } finally {
    $("submit").disabled = false;
  }
});`;
  return { body, script };
}

/** GET /sign-in: sign in, or create an account, then continue the OAuth flow. */
export function signInPage(): Response {
  const form = credentialsForm(`document.body.innerHTML = "<h1>You're signed in</h1><p>You can close this tab.</p>";`);
  const body = `
<h1>Sign in to Stockroom</h1>
<p class="muted">Sign in to connect your Stockroom sales data to Claude or ChatGPT.</p>
${form.body}`;
  return page("Sign in", body, form.script);
}

/**
 * GET /select-company: someone in more than one company picks the one this
 * connection is for. Better Auth sends them here after sign-in (postLogin in
 * auth.ts). Choosing sets the company active in the session, then resumes the
 * OAuth flow, which checks the choice again before it goes on to consent.
 */
export async function selectCompanyPage(
  request: Request,
  auth: Auth,
  secret: string,
  db: D1Database,
): Promise<Response> {
  const oauthQuery = new URL(request.url).search.slice(1);
  if (!(await verifyOAuthQueryParams(oauthQuery, secret))) {
    return page("Sign-in expired", "<h1>This sign-in link has expired</h1><p>Start again from Claude or ChatGPT.</p>", "");
  }
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return page("Signed out", "<h1>You're signed out</h1><p>Start again from Claude or ChatGPT.</p>", "");
  }

  // Only this user's own companies: the page can't offer one they aren't in,
  // and Better Auth's set-active refuses one anyway.
  const { results } = await db
    .prepare(
      `SELECT o."id" AS id, o."name" AS name, m."role" AS role
       FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
       WHERE m."userId" = ?1 ORDER BY o."name"`,
    )
    .bind(session.user.id)
    .all<{ id: string; name: string; role: string }>();

  const buttons = results
    .map(
      (company) =>
        `<li><button data-org="${escapeHtml(company.id)}">${escapeHtml(company.name)}</button>
         <span class="muted">${escapeHtml(company.role)}</span></li>`,
    )
    .join("");
  const body = `
<h1>Which company?</h1>
<p><strong>${escapeHtml(session.user.email)}</strong> belongs to more than one company.
Choose the one this connection is for. To use another company later, remove the
connector and add it again.</p>
<ul style="list-style: none; padding: 0">${buttons}</ul>
<p class="error" id="error" role="alert"></p>`;

  const script = `${POST_AND_FOLLOW}
for (const button of document.querySelectorAll("button[data-org]")) {
  button.addEventListener("click", async () => {
    document.getElementById("error").textContent = "";
    try {
      const response = await fetch("/api/auth/organization/set-active", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ organizationId: button.dataset.org }),
      });
      if (!response.ok) throw new Error("That company couldn't be chosen. Try again.");
      await postAndFollow("/api/auth/oauth2/continue", { postLogin: true });
    } catch (error) {
      document.getElementById("error").textContent = error.message;
    }
  });
}`;
  return page("Choose a company", body, script);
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
<p><strong>${escapeHtml(clientName)}</strong> wants to use your company's Stockroom data as
<strong>${escapeHtml(session.user.email)}</strong>.</p>
${scopes.includes("stockroom:read") ? "<p>It will be able to <strong>read</strong> your company's orders, sales, policies and settings.</p>" : ""}
${scopes.includes("stockroom:write") ? "<p>It will be able to <strong>make changes</strong> your role allows, such as creating orders. Anything that can't be undone still asks you to confirm.</p>" : ""}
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

/**
 * GET /invitation?id=...: the link an admin's invite_member call returns. The
 * invited person signs in (or creates an account) with the invited email,
 * then accepts or declines. Better Auth checks the invitation, its expiry and
 * that the signed-in email matches before it adds anyone.
 */
export async function invitationPage(request: Request, auth: Auth, db: D1Database): Promise<Response> {
  const id = new URL(request.url).searchParams.get("id") ?? "";
  const invitation = /^[A-Za-z0-9_-]{1,128}$/.test(id)
    ? await db
        .prepare(
          `SELECT i."id" AS id, i."email" AS email, i."role" AS role, i."status" AS status,
                  i."expiresAt" AS expiresAt, o."name" AS company
           FROM "invitation" i JOIN "organization" o ON o."id" = i."organizationId"
           WHERE i."id" = ?1`,
        )
        .bind(id)
        .first<{ id: string; email: string; role: string; status: string; expiresAt: string | number; company: string }>()
    : null;
  // One message for missing, used, declined and expired, so the page says
  // nothing about invitations it wasn't given a live link to.
  const expired = invitation ? new Date(invitation.expiresAt).getTime() < Date.now() : true;
  if (!invitation || invitation.status !== "pending" || expired) {
    return page(
      "Invitation",
      "<h1>This invitation can't be used</h1><p>It may have expired or been used already. Ask your company's admin for a new one.</p>",
      "",
    );
  }

  const heading = `<h1>Join ${escapeHtml(invitation.company)}</h1>
<p class="muted">You've been invited as <strong>${escapeHtml(invitation.role)}</strong>,
at <strong>${escapeHtml(invitation.email)}</strong>.</p>`;

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    const form = credentialsForm("location.reload();");
    return page("Invitation", `${heading}<p>Sign in, or create an account, with that email.</p>${form.body}`, form.script);
  }

  if (session.user.email.toLowerCase() !== invitation.email.toLowerCase()) {
    const body = `${heading}
<p>You're signed in as <strong>${escapeHtml(session.user.email)}</strong>, which isn't the invited email.</p>
<button id="out">Sign out and use another account</button>`;
    const script = `document.getElementById("out").addEventListener("click", async () => {
  await fetch("/api/auth/sign-out", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  location.reload();
});`;
    return page("Invitation", body, script);
  }

  const body = `${heading}
<p class="error" id="error" role="alert"></p>
<button id="accept">Accept</button> <button id="decline">Decline</button>`;
  const script = `
async function answer(path, done) {
  document.getElementById("error").textContent = "";
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ invitationId: ${JSON.stringify(invitation.id)} }),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    document.getElementById("error").textContent = data.message || "Something went wrong. Try again.";
    return;
  }
  document.body.innerHTML = done;
}
document.getElementById("accept").addEventListener("click", () => answer("/api/auth/organization/accept-invitation",
  "<h1>You've joined</h1><p>Add (or reconnect) the Stockroom connector in Claude or ChatGPT and choose this company.</p>"));
document.getElementById("decline").addEventListener("click", () => answer("/api/auth/organization/reject-invitation",
  "<h1>Invitation declined</h1><p>You can close this tab.</p>"));`;
  return page("Invitation", body, script);
}

/**
 * Step 20: where Stripe Checkout sends the user back. Both pages are static:
 * they show no plan and change nothing. The plan changes only when Stripe's
 * signed webhook arrives (src/billing.ts), which is usually within seconds.
 */
export function billingDonePage(): Response {
  return page(
    "Payment received",
    `<main><h1>Thank you</h1>
<p>Stripe has your payment details. Your company's plan changes as soon as Stripe confirms the payment to Stockroom, usually within a few seconds.</p>
<p>Go back to your chat and ask the assistant to check your plan (it uses <code>get_my_plan</code>).</p></main>`,
    "",
  );
}

export function billingCancelledPage(): Response {
  return page(
    "Checkout cancelled",
    `<main><h1>Nothing was charged</h1>
<p>You left Stripe's checkout before paying, so your plan is unchanged.</p>
<p>Go back to your chat. You can ask the assistant to upgrade again at any time.</p></main>`,
    "",
  );
}
