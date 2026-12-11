import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { isAllowedCimdClientId } from "../src/cimd-fetch";
import { isAllowedRedirectUri } from "../src/redirect-allowlist";

// The discovery documents, the DCR redirect allowlist and the sign-in flow,
// checked through the Worker's real routes. D1 is the local test database.

const BASE = "http://localhost";

async function getJson(path: string): Promise<Record<string, unknown>> {
  const response = await exports.default.fetch(new Request(`${BASE}${path}`));
  expect(response.status, path).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

function register(redirectUris: string[]): Promise<Response> {
  return exports.default.fetch(
    new Request(`${BASE}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Test client",
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    }),
  );
}

describe("discovery", () => {
  it("serves protected resource metadata for /mcp", async () => {
    const metadata = await getJson("/.well-known/oauth-protected-resource");
    expect(metadata.resource).toBe(`${BASE}/mcp`);
    expect(metadata.authorization_servers).toEqual([expect.stringContaining(BASE)]);
  });

  it("advertises CIMD, public clients and S256 PKCE, which Claude needs before it uses CIMD", async () => {
    const metadata = await getJson("/.well-known/oauth-authorization-server/api/auth");
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
    expect(metadata.code_challenge_methods_supported).toContain("S256");
    expect(metadata.registration_endpoint).toBe(`${BASE}/api/auth/oauth2/register`);
  });

  it("offers no client_credentials grant, so there are no tokens without a user", async () => {
    const metadata = await getJson("/.well-known/oauth-authorization-server/api/auth");
    expect(metadata.grant_types_supported).toEqual(
      expect.arrayContaining(["authorization_code", "refresh_token"]),
    );
    expect(metadata.grant_types_supported).not.toContain("client_credentials");
  });
});

describe("dynamic client registration", () => {
  it("accepts a loopback redirect, as the MCP Inspector uses", async () => {
    const response = await register(["http://localhost:6274/oauth/callback"]);
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    const client = (await response.json()) as { client_id?: string };
    expect(client.client_id).toBeTruthy();
  });

  it("accepts Claude's callback", async () => {
    const response = await register(["https://claude.ai/api/mcp/auth_callback"]);
    expect(response.status).toBeLessThan(300);
  });

  it("refuses a redirect URI the attacker controls", async () => {
    const response = await register(["https://evil.example/callback"]);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_redirect_uri" });
  });

  it("refuses a mix of an allowed and a disallowed URI", async () => {
    const response = await register(["http://localhost:6274/oauth/callback", "https://evil.example/cb"]);
    expect(response.status).toBe(400);
  });
});

describe("redirect and CIMD allowlists", () => {
  it.each([
    ["http://localhost:6274/oauth/callback", true],
    ["http://127.0.0.1:33418/callback", true],
    ["https://claude.ai/api/mcp/auth_callback", true],
    ["https://chatgpt.com/connector_platform_oauth_redirect", true],
    ["https://chatgpt.com/connector/oauth/abc_123", true],
    ["https://claude.ai/api/mcp/auth_callback?x=1", false],
    ["https://claude.ai.evil.example/api/mcp/auth_callback", false],
    ["https://chatgpt.com/connector/oauth/a/b", false],
    ["http://claude.ai/api/mcp/auth_callback", false],
    ["https://user@claude.ai/api/mcp/auth_callback", false],
  ])("redirect %s is allowed: %s", (uri, allowed) => {
    expect(isAllowedRedirectUri(uri)).toBe(allowed);
  });

  it.each([
    ["https://chatgpt.com/oauth/client.json", true],
    ["https://claude.ai/oauth/mcp-oauth-client-metadata", true],
    // Same sites, other documents: refused now that the list is exact.
    ["https://claude.ai/oauth/claude-code-client-metadata", false],
    ["https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client", false],
    ["https://chatgpt.com/oauth/other.json", false],
    // Near misses.
    ["https://claude.ai/oauth/mcp-oauth-client-metadata?x=1", false],
    ["https://claude.ai/oauth/mcp-oauth-client-metadata/", false],
    ["http://chatgpt.com/oauth/client.json", false],
    ["https://claude.ai:8443/oauth/mcp-oauth-client-metadata", false],
    ["https://evil.example/client.json", false],
  ])("CIMD client_id %s is allowed: %s", (url, allowed) => {
    expect(isAllowedCimdClientId(url)).toBe(allowed);
  });
});

describe("sign-up", () => {
  it("creates a personal company with the new user as its admin, and makes it active", async () => {
    const signUp = await exports.default.fetch(
      new Request(`${BASE}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE },
        body: JSON.stringify({ name: "Ayesha", email: "ayesha@example.com", password: "a-long-test-password" }),
      }),
    );
    expect(signUp.status).toBe(200);
    const cookie = signUp.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("session_token");

    const headers = { cookie: cookie.split(";")[0] ?? "", origin: BASE };
    const session = await exports.default.fetch(new Request(`${BASE}/api/auth/get-session`, { headers }));
    const { session: s } = (await session.json()) as { session: { activeOrganizationId: string | null } };
    expect(s.activeOrganizationId).toBeTruthy();

    const role = await exports.default.fetch(
      new Request(`${BASE}/api/auth/organization/get-active-member-role`, { headers }),
    );
    expect(await role.json()).toMatchObject({ role: "admin" });
  });
});
