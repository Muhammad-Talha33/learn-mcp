import { env, exports } from "cloudflare:workers";

// Gets a real access token the way Claude, ChatGPT or the MCP Inspector does:
// register a client, send a signed-in user to /oauth2/authorize with PKCE,
// accept on the consent step, then swap the code for a token. Running the
// whole flow means the tests check the tokens the server really issues.

const BASE = "http://localhost";
const REDIRECT_URI = "http://localhost:6274/oauth/callback";

/** Step 16: what Claude and ChatGPT ask for: sign-in, plus read and write. */
export const FULL_SCOPE = "openid profile email offline_access stockroom:read stockroom:write";
/** A connection that may only read (the user allowed read access only). */
export const READ_ONLY_SCOPE = "openid profile email offline_access stockroom:read";

export async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("origin", BASE);
  // A different made-up client IP for each call. Better Auth rate-limits
  // sign-up, sign-in and registration per IP (counted in D1), and the tests
  // sign up dozens of people in seconds from "one" address.
  if (!headers.has("cf-connecting-ip")) {
    const [a, b] = crypto.getRandomValues(new Uint8Array(2));
    headers.set("cf-connecting-ip", `10.${a}.${b}.${1 + (Date.now() % 250)}`);
  }
  return exports.default.fetch(new Request(`${BASE}${path}`, { ...init, headers, redirect: "manual" }));
}

export async function postJson(path: string, body: unknown, cookie?: string): Promise<Response> {
  return call(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

function base64Url(bytes: ArrayBuffer | Uint8Array): string {
  const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return btoa(String.fromCharCode(...array)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function expectOk(response: Response, step: string): Promise<Response> {
  if (response.status >= 400) throw new Error(`${step}: HTTP ${response.status} ${await response.text()}`);
  return response;
}

/** Signs a user up (or in, if they exist) and returns their session cookie. */
export async function signIn(email: string, name = email.split("@")[0] ?? "Test user"): Promise<string> {
  const password = "a-long-test-password";
  let response = await postJson("/api/auth/sign-in/email", { email, password });
  if (response.status !== 200) {
    response = await expectOk(await postJson("/api/auth/sign-up/email", { email, password, name }), "sign-up");
  }
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("sign-in set no session cookie");
  return cookie;
}

/** Where Better Auth's response says to go next: a Location header or a JSON { url }. */
async function nextUrl(response: Response, step: string): Promise<URL> {
  await expectOk(response, step);
  const location = response.headers.get("location") ?? ((await response.json()) as { url?: string }).url;
  if (!location) throw new Error(`${step}: no redirect`);
  return new URL(location, BASE);
}

/** A registered client and a started authorization: where Better Auth sends the browser first. */
export async function startAuthorization(
  cookie: string,
  scope = FULL_SCOPE,
): Promise<{ next: URL; clientId: string; verifier: string }> {
  const registered = await expectOk(
    await postJson("/api/auth/oauth2/register", {
      client_name: "Vitest",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
    "register",
  );
  const { client_id: clientId } = (await registered.json()) as { client_id: string };

  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope,
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  });
  const next = await nextUrl(await call(`/api/auth/oauth2/authorize?${authorize}`, { headers: { cookie } }), "authorize");
  return { next, clientId, verifier };
}

/** Comes back from /select-company the way the page does, and returns where Better Auth sends the browser next. */
export async function continueFromPicker(cookie: string, picker: URL, orgId?: string): Promise<URL> {
  if (orgId) {
    await expectOk(await postJson("/api/auth/organization/set-active", { organizationId: orgId }, cookie), "set-active");
  }
  return nextUrl(
    await postJson("/api/auth/oauth2/continue", { postLogin: true, oauth_query: picker.search.slice(1) }, cookie),
    "select company",
  );
}

/** Sets a company active in a session through Better Auth, as the picker page does. */
export async function setActiveCompany(cookie: string, orgId: string): Promise<Response> {
  return postJson("/api/auth/organization/set-active", { organizationId: orgId }, cookie);
}

/**
 * Runs the full OAuth flow for a session cookie and returns an access token.
 * Someone in more than one company is sent to /select-company; the test picks
 * `orgId` there (or the session's current company) the way the page does:
 * set it active, then continue the flow.
 */
export async function accessTokenFor(cookie: string, orgId?: string, scope = FULL_SCOPE): Promise<string> {
  const started = await startAuthorization(cookie, scope);
  const { clientId, verifier } = started;
  let next = started.next;

  if (next.pathname === "/select-company") next = await continueFromPicker(cookie, next, orgId);

  // A first-time client goes to the consent page; accept as the user would.
  if (next.pathname === "/consent") {
    next = await nextUrl(
      await postJson("/api/auth/oauth2/consent", { accept: true, oauth_query: next.search.slice(1) }, cookie),
      "consent",
    );
  }
  const code = next.searchParams.get("code");
  if (!code) throw new Error(`no code in redirect: ${next}`);

  const token = await expectOk(
    await call("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        code_verifier: verifier,
        resource: `${BASE}/mcp`,
      }),
    }),
    "token",
  );
  const { access_token: accessToken } = (await token.json()) as { access_token: string };
  return accessToken;
}

/** Signs a user in and returns an access token for /mcp. */
export async function connectAs(email: string): Promise<string> {
  return accessTokenFor(await signIn(email));
}

/** Adds a user to a company straight in D1, as an accepted invitation would. */
export async function addMember(orgId: string, email: string, role: "admin" | "manager" | "staff" = "staff"): Promise<string> {
  const user = await env.AUTH_DB.prepare('SELECT "id" FROM "user" WHERE "email" = ?').bind(email).first<{ id: string }>();
  if (!user) throw new Error(`no user ${email}`);
  await env.AUTH_DB.prepare(
    'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
  )
    .bind(crypto.randomUUID(), orgId, user.id, role, new Date().toISOString())
    .run();
  return user.id;
}

/**
 * Signs a user in as a member of an existing company and returns an access
 * token for that company. Adds the membership straight to the test database
 * (test/tenancy/ checks the real invitation flow), then picks the company on
 * the company picker, as the user would.
 */
export async function connectAsMemberOf(
  orgId: string,
  email: string,
  role: "admin" | "manager" | "staff" = "staff",
): Promise<string> {
  const cookie = await signIn(email);
  await addMember(orgId, email, role);
  return accessTokenFor(cookie, orgId);
}
