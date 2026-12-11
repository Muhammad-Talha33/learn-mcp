import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { readDevVars, serverOrigin, writeDevVars } from "./dev-vars.ts";

// npm run evals:token: gets a READ-ONLY token for the eval run, for a test
// user on the deployed server (learn-mcp-step-19), without the token ever being pasted or printed.
//
// It is the same OAuth flow Claude and ChatGPT use (authorization code with
// PKCE), with a loopback redirect, which the server allows for native clients
// (src/redirect-allowlist.ts):
//   1. registers a public client once (Dynamic Client Registration), redirect
//      http://127.0.0.1:8976/callback;
//   2. opens the sign-in page in your browser: sign in as the TEST user, pick
//      the test company, and allow access;
//   3. catches the code on 127.0.0.1, swaps it for tokens and writes them to
//      .dev.vars (git-ignored) as EVAL_MCP_TOKEN and EVAL_MCP_REFRESH_TOKEN.
//
// It asks only for stockroom:read (plus openid and offline_access for the
// refresh token), so even a model that tried a write tool would be refused by
// the server (src/guard.ts). The access token lasts an hour; npm run evals
// refreshes it before each run.
//
// Step 19: the token is for the one deployed server (serverOrigin). Step 19 runs
// no evals in CI, so --github below is a step 18 leftover you should not need.
//   npm run evals:token                 for your own runs: saved in .dev.vars
//   npm run evals:token -- --github     for the release gate in CI: the same
//       sign-in, but the refresh token goes straight into the GitHub secret
//       EVAL_MCP_REFRESH_TOKEN of the production environment (gh secret set,
//       through stdin), and is never saved on this machine or printed.
// Two sign-ins give two separate refresh tokens. That matters because the
// server rotates refresh tokens: each use returns a new one and retires the
// old one at once. If your laptop and CI shared one, whichever used it first
// would break the other. In CI, after each use, the new refresh token is
// written back to the same GitHub secret (pushSecret below, run by
// .github/workflows/step-18-ci.yml with a fine-grained token that may only
// write this repository's secrets). An unused refresh token expires after 30
// days; then run npm run evals:token -- --github again.

const PORT = 8976;
const REDIRECT_URI = `http://127.0.0.1:${PORT}/callback`;
const SCOPE = "openid offline_access stockroom:read";

interface Metadata {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
}

/** Finds the authorization server the way an MCP client does: from the resource's own metadata. */
export async function discover(origin: string): Promise<Metadata> {
  const resource = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`);
  if (!resource.ok) throw new Error(`No resource metadata at ${origin} (${resource.status}). Is the server deployed?`);
  const issuer = new URL(((await resource.json()) as { authorization_servers: string[] }).authorization_servers[0]!);
  const path = issuer.pathname.replace(/\/$/, "");
  // RFC 8414 puts the issuer's path after the well-known name; OpenID puts it before.
  for (const url of [`${issuer.origin}/.well-known/oauth-authorization-server${path}`, `${issuer.origin}${path}/.well-known/openid-configuration`]) {
    const res = await fetch(url);
    if (res.ok) return (await res.json()) as Metadata;
  }
  throw new Error(`No authorization server metadata for ${issuer.href}.`);
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

export async function tokenRequest(tokenEndpoint: string, body: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(body),
  });
  const json = (await res.json().catch(() => ({}))) as Partial<TokenResponse> & { error?: string; error_description?: string };
  if (!res.ok || !json.access_token) {
    // The error fields never contain a token.
    throw new Error(`Token request failed (${res.status}): ${json.error ?? ""} ${json.error_description ?? ""}`.trim());
  }
  return json as TokenResponse;
}

/** Swaps the saved refresh token for a fresh access token and saves both. Returns the access token. */
export async function refreshEvalToken(): Promise<string> {
  const vars = readDevVars();
  const clientId = vars.get("EVAL_MCP_CLIENT_ID");
  const refresh = vars.get("EVAL_MCP_REFRESH_TOKEN");
  if (!clientId || !refresh) throw new Error("No eval token yet. Run: npm run evals:token");
  const origin = serverOrigin(vars);
  const meta = await discover(origin);
  const tokens = await tokenRequest(meta.token_endpoint, {
    grant_type: "refresh_token",
    refresh_token: refresh,
    client_id: clientId,
    resource: `${origin}/mcp`,
  });
  writeDevVars({
    EVAL_MCP_TOKEN: tokens.access_token,
    ...(tokens.refresh_token ? { EVAL_MCP_REFRESH_TOKEN: tokens.refresh_token } : {}),
  });
  return tokens.access_token;
}

/**
 * Sets a secret of the GitHub environment "production" with the gh CLI. The
 * value goes in through stdin, so it is never on a command line, in a log or
 * on screen. gh uses your login locally, and GH_TOKEN (the write-back token)
 * in CI.
 */
export function pushSecret(name: string, value: string): void {
  execFileSync("gh", ["secret", "set", name, "--env", "production"], { input: value, stdio: ["pipe", "ignore", "inherit"] });
}

function openBrowser(url: string): void {
  // No shell, so the & in the URL is passed through as it is.
  const [cmd, args] =
    process.platform === "win32" ? ["explorer.exe", [url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

async function main(): Promise<void> {
  const vars = readDevVars();
  const origin = serverOrigin(vars);
  const meta = await discover(origin);

  let clientId = vars.get("EVAL_MCP_CLIENT_ID");
  if (!clientId) {
    if (!meta.registration_endpoint) throw new Error("The server offers no client registration.");
    const res = await fetch(meta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Stockroom evals (local script)",
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: SCOPE,
      }),
    });
    const json = (await res.json().catch(() => ({}))) as { client_id?: string; error?: string };
    if (!res.ok || !json.client_id) throw new Error(`Client registration failed (${res.status}) ${json.error ?? ""}`);
    clientId = json.client_id;
    writeDevVars({ EVAL_MCP_CLIENT_ID: clientId });
  }

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");
  const authorize = new URL(meta.authorization_endpoint);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${origin}/mcp`,
  }).toString();

  const code = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close();
      reject(new Error("No sign-in within 5 minutes. Run npm run evals:token again."));
    }, 5 * 60_000);
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", REDIRECT_URI);
      if (url.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      const ok = url.searchParams.get("state") === state && url.searchParams.get("code");
      res.writeHead(ok ? 200 : 400, { "content-type": "text/plain" });
      res.end(ok ? "Signed in. The eval token is saved in .dev.vars; you can close this tab." : "Sign-in failed or was cancelled.");
      clearTimeout(timer);
      server.close();
      if (ok) resolve(url.searchParams.get("code")!);
      else reject(new Error(`Sign-in failed: ${url.searchParams.get("error") ?? "state mismatch"}`));
    });
    server.listen(PORT, "127.0.0.1", () => {
      console.log("Opening the sign-in page in your browser. Sign in as the TEST user, pick the test company and allow access.");
      console.log(`If no browser opens, open this address yourself (it holds no secret):\n${authorize.href}`);
      openBrowser(authorize.href);
    });
  });

  const tokens = await tokenRequest(meta.token_endpoint, {
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    code_verifier: verifier,
    resource: `${origin}/mcp`,
  });
  if (tokens.scope && /stockroom:write/.test(tokens.scope)) {
    throw new Error("The token has stockroom:write; refusing to save it. The eval run must be read-only.");
  }
  if (process.argv.includes("--github")) {
    if (!tokens.refresh_token) throw new Error("The server issued no refresh token, so CI couldn't keep the token fresh.");
    pushSecret("EVAL_MCP_CLIENT_ID", clientId);
    pushSecret("EVAL_MCP_REFRESH_TOKEN", tokens.refresh_token);
    console.log("Saved EVAL_MCP_CLIENT_ID and EVAL_MCP_REFRESH_TOKEN as secrets of the GitHub environment production. Nothing was saved here or printed.");
    return;
  }
  writeDevVars({
    EVAL_MCP_TOKEN: tokens.access_token,
    ...(tokens.refresh_token ? { EVAL_MCP_REFRESH_TOKEN: tokens.refresh_token } : {}),
  });
  console.log(
    `Saved the eval token in .dev.vars (scope: ${tokens.scope ?? SCOPE}; expires in ${tokens.expires_in ?? "?"} s; ` +
      `refresh token ${tokens.refresh_token ? "saved" : "NOT issued"}). It was not printed.`,
  );
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
