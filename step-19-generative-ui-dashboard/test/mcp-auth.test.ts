import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connectAs } from "./oauth";

// /mcp refuses calls without a valid token, tells the client where to sign in,
// and gives tool handlers the caller's user, company and current role.

function whoamiRequest(token?: string): Request {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "whoami",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "whoami",
        arguments: {},
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

describe("/mcp without a valid token", () => {
  it("answers 401 with a WWW-Authenticate header pointing at the resource metadata", async () => {
    const response = await exports.default.fetch(whoamiRequest());
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain('resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"');
  });

  it("refuses a made-up token", async () => {
    const response = await exports.default.fetch(whoamiRequest("not-a-real-token"));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("invalid_token");
  });

  it("refuses the GET change stream without a token too", async () => {
    const response = await exports.default.fetch(
      new Request("http://localhost/mcp", { headers: { Host: "localhost", Accept: "text/event-stream" } }),
    );
    expect(response.status).toBe(401);
  });
});

describe("/mcp with a valid token", () => {
  let token: string;
  beforeAll(async () => {
    token = await connectAs("whoami-user@example.com");
  }, 30_000);

  it("gives the tool the user, the company from the token and the role from the database", async () => {
    const response = await exports.default.fetch(whoamiRequest(token));
    expect(response.status).toBe(200);
    const reply = (await response.json()) as { result: { structuredContent: Record<string, string> } };
    const { userId, orgId, role } = reply.result.structuredContent;
    expect(role).toBe("admin");

    const member = await env.AUTH_DB.prepare('SELECT role FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
      .bind(userId, orgId)
      .first<{ role: string }>();
    expect(member?.role).toBe("admin");
  });

  it("sees a role change on the next call, without a new token", async () => {
    const first = (await (await exports.default.fetch(whoamiRequest(token))).json()) as {
      result: { structuredContent: { userId: string; orgId: string } };
    };
    const { userId, orgId } = first.result.structuredContent;
    const demote = env.AUTH_DB.prepare('UPDATE "member" SET role = ? WHERE "userId" = ? AND "organizationId" = ?');

    await demote.bind("member", userId, orgId).run();
    const after = (await (await exports.default.fetch(whoamiRequest(token))).json()) as {
      result: { structuredContent: { role: string } };
    };
    expect(after.result.structuredContent.role).toBe("member");
    await demote.bind("admin", userId, orgId).run();
  });

  it("answers 403, not 401, once the user is removed from the company", async () => {
    const first = (await (await exports.default.fetch(whoamiRequest(token))).json()) as {
      result: { structuredContent: { userId: string; orgId: string } };
    };
    const { userId, orgId } = first.result.structuredContent;
    const row = await env.AUTH_DB.prepare('SELECT * FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
      .bind(userId, orgId)
      .first<Record<string, string>>();
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "id" = ?').bind(row?.id).run();

    const response = await exports.default.fetch(whoamiRequest(token));
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no longer a member");

    // Put the membership back for any later test in this file.
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(row?.id, row?.organizationId, row?.userId, row?.role, row?.createdAt)
      .run();
  });
});

describe("tokens that don't name a user and a company", () => {
  // Signed with this server's own keys, for the right audience, so only our
  // identity check can refuse them. Without the client_credentials grant the
  // server can't issue such a token; this proves /mcp refuses one anyway.
  async function signedToken(payload: Record<string, unknown>): Promise<string> {
    const { createAuth, mcpResourceUrl } = await import("../src/auth");
    const auth = createAuth(env);
    const { token } = await auth.api.signJWT({
      body: {
        payload: { aud: mcpResourceUrl(env), azp: "test-client", scope: "openid stockroom:read stockroom:write", ...payload },
        // Access tokens are issued by the OAuth server under /api/auth.
        overrideOptions: { jwt: { issuer: `${env.BETTER_AUTH_URL}/api/auth` } },
      },
    });
    return token;
  }

  it("refuses a token with no user", async () => {
    const response = await exports.default.fetch(whoamiRequest(await signedToken({ org_id: "org-1" })));
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no company");
  });

  it("refuses a token with a user but no org_id", async () => {
    const response = await exports.default.fetch(whoamiRequest(await signedToken({ sub: "user-1" })));
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no company");
  });

  it.each(["/api/auth/token", "/api/auth/sign-jwt"])(
    "offers no browser route to a signed JWT: %s is 404",
    async (path) => {
      const response = await exports.default.fetch(
        new Request(`http://localhost${path}`, {
          method: path.endsWith("sign-jwt") ? "POST" : "GET",
          headers: { "content-type": "application/json", origin: "http://localhost" },
          body: path.endsWith("sign-jwt") ? JSON.stringify({ payload: { sub: "x" } }) : undefined,
        }),
      );
      expect(response.status).toBe(404);
    },
  );

  it("refuses the client_credentials grant at the token endpoint", async () => {
    // A real registered client, so the refusal is about the grant, not an
    // unknown client.
    const registered = await exports.default.fetch(
      new Request("http://localhost/api/auth/oauth2/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Grant test",
          redirect_uris: ["http://localhost:6274/oauth/callback"],
          token_endpoint_auth_method: "none",
        }),
      }),
    );
    const { client_id: clientId } = (await registered.json()) as { client_id: string };

    const response = await exports.default.fetch(
      new Request("http://localhost/api/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId }),
      }),
    );
    const body = await response.text();
    expect(response.status, body).toBeGreaterThanOrEqual(400);
    expect(body).not.toContain("access_token");
    expect(body).toMatch(/unsupported_grant_type|unauthorized_client/);
  });
});
