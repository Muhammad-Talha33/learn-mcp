import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "../src/cimd-fetch";

// Our CIMD fetcher, with the network replaced by a stub so each upstream
// answer can be chosen. The stub also records what we asked for.

const CLAUDE_DOC = "https://claude.ai/oauth/mcp-oauth-client-metadata";

function stubUpstream(response: Response) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("CIMD fetcher", () => {
  it.each([301, 302, 303, 307, 308])("hands a %i redirect back without following it", async (status) => {
    const upstream = stubUpstream(
      new Response("moved", { status, headers: { location: "https://evil.example/client.json" } }),
    );
    const response = await fetchClientMetadataResource(CLAUDE_DOC);

    expect(response.status).toBe(status);
    expect(await response.text()).toBe("");
    // One request, to the document itself, with redirects turned off.
    expect(upstream).toHaveBeenCalledTimes(1);
    const [request, init] = upstream.mock.calls[0] ?? [];
    expect((request as Request).url).toBe(CLAUDE_DOC);
    expect(init).toMatchObject({ redirect: "manual" });
  });

  it("lets 304 Not Modified through, with the If-None-Match header sent upstream", async () => {
    const upstream = stubUpstream(new Response(null, { status: 304, headers: { etag: '"v1"' } }));
    const response = await fetchClientMetadataResource(CLAUDE_DOC, { headers: { "if-none-match": '"v1"' } });

    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe('"v1"');
    const [request] = upstream.mock.calls[0] ?? [];
    expect((request as Request).headers.get("if-none-match")).toBe('"v1"');
  });

  it("passes a 200 document through unchanged", async () => {
    stubUpstream(Response.json({ client_id: CLAUDE_DOC }));
    const response = await fetchClientMetadataResource(CLAUDE_DOC);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ client_id: CLAUDE_DOC });
  });

  it.each([
    ["a site that isn't on the list", "https://evil.example/client.json"],
    ["plain http", "http://claude.ai/oauth/mcp-oauth-client-metadata"],
    ["a non-default port", "https://claude.ai:8443/oauth/mcp-oauth-client-metadata"],
  ])("refuses %s without touching the network", async (_case, url) => {
    const upstream = stubUpstream(new Response("{}"));
    await expect(fetchClientMetadataResource(url)).rejects.toThrow(TypeError);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses anything but GET and HEAD", async () => {
    const upstream = stubUpstream(new Response("{}"));
    await expect(fetchClientMetadataResource(CLAUDE_DOC, { method: "POST", body: "{}" })).rejects.toThrow(
      TypeError,
    );
    expect(upstream).not.toHaveBeenCalled();
  });
});
