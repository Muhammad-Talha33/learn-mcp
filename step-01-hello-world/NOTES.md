# Step 01 notes

**Live MCP URL:** https://learn-mcp-step-01.mtalha-dev.workers.dev/mcp

A minimal remote MCP server on Cloudflare Workers, over Streamable HTTP, with no auth. It has two tools:

- `greet`: takes a required `name` and returns a friendly greeting.
- `get_time`: takes an optional IANA `timezone` (default `UTC`) and returns the current time. An unknown zone returns a recoverable error.

Tested in claude.ai (`claude.png`) and ChatGPT (`chatgpt.png`).

## How it is built

- `src/index.ts`: creates `createMcpHandler` (from `agents/mcp/server`) **once** at module level and serves `/mcp`. Any other path returns 404.
- `src/server.ts`: the factory. It builds a **new** `McpServer` (MCP SDK v2) and registers the tools on **every request**, so nothing about a request is kept in memory.
- `src/tools.ts`: the two tools, with Zod input and output schemas, structured content and read-only annotations.
- `test/greet-concurrency.test.ts`: sends 20 concurrent `greet` calls inside the Workers runtime and checks that each reply has its own name.

## Run locally

On Windows PowerShell, use `npm.cmd` and `npx.cmd` if script execution is blocked.

```powershell
cd step-01-hello-world
npm install
npm run dev
```

The server runs at `http://localhost:8787/mcp`. To inspect it, run `npx @modelcontextprotocol/inspector`, choose **Streamable HTTP**, enter that URL and click **Connect**. Then list and call the tools.

## Test

```powershell
npm test            # Vitest in the Workers runtime
npm run typecheck   # wrangler types, then tsc for src/ and test/
```

The test loads the Worker once in `beforeAll`, because the first request pays a cold start of one to a few seconds. The 20 calls themselves take about 100 ms.

When testing by hand with curl, the 2026-07-28 transport needs an `Mcp-Method` header matching the JSON-RPC method, an `Mcp-Name` header on `tools/call`, and the protocol version, client info and capabilities in `params._meta`.

## Deploy

```powershell
npx wrangler login    # once, in the browser
npx wrangler whoami   # check it is the bootcamp account
npm run deploy
```

This deploys the Worker `learn-mcp-step-01` to `https://learn-mcp-step-01.<subdomain>.workers.dev`. Clients use that address plus `/mcp`.

## Connect clients

- **claude.ai / Claude Desktop:** go to Settings → Connectors → Add custom connector, enter the `/mcp` URL, and click Add. Turn the connector on in a new chat.
- **ChatGPT:**
  1. In the left sidebar, click **Plugins**.
  2. Click **Add**, then **Add custom MCP server**.
  3. Enter a **Name** for the plugin (for example `Stockroom step 01`) and, optionally, a **Description**.
  4. Under **Connection**, enter the `/mcp` URL.
  5. Under **Authentication**, choose **No authentication**.
  6. Tick **I understand and want to continue**, then click **Create** to add it as a plugin.
  7. In a chat, select it with `@`, or name it in the prompt, for example: `Use the Stockroom step 01 plugin to greet Talha`.

## What I learned

- The handler is created once, but the `McpServer` is created per request. Sharing one server happens to work for `greet` today, but Cloudflare's docs forbid it, and from step 4, when the server knows who is calling, it would leak one user's or company's context into another's requests.
- `@cloudflare/vitest-pool-workers` has been renamed to `@cloudflare/vitest-plugin`.
- A direct `exports.default.fetch()` call in a test needs an explicit `Host` header, because the handler refuses requests without one.
