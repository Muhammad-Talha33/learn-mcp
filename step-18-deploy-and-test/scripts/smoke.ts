import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readDevVars } from "./dev-vars.ts";
import { refreshEvalToken } from "./eval-token.ts";

// npm run smoke -- <staging|production> [--signed-in]
//
// Step 18: the quick check that a deployed server really works, run by CI
// after every deploy and by hand after each release step (RELEASE.md). It
// needs no secret for the public checks:
//   1. the protected-resource metadata answers 200 and names this /mcp URL;
//   2. /mcp without a token answers 401 (the server asks for sign-in);
//   3. /mcp from another web origin answers 403 (step 16's Origin check);
//   4. /mcp with a made-up token answers 401.
//
// With --signed-in (staging only, used by the release gate in CI) it also
// signs in as the eval test user with the read-only token from .dev.vars and
// checks the real path, tenant isolation included:
//   5. tools/list returns the tools;
//   6. whoami answers, for the eval company;
//   7. get_order for FOREIGN_ORDER_REF, an order that exists only in ANOTHER
//      staging company, answers not found: another company's order must look
//      exactly like no order (the cross-tenant rule, live, on staging).
// Nothing it prints holds a token or a secret.

const [target] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const signedIn = process.argv.includes("--signed-in");
if (target !== "staging" && target !== "production") {
  console.error("Usage: npm run smoke -- <staging|production> [--signed-in]");
  process.exit(1);
}

/** The environment's public URL, from its BETTER_AUTH_URL in wrangler.jsonc. */
function originOf(env: "staging" | "production"): string {
  const config = readFileSync(join(import.meta.dirname, "..", "wrangler.jsonc"), "utf8");
  const urls = [...config.matchAll(/"BETTER_AUTH_URL"\s*:\s*"([^"]+)"/g)].map((m) => new URL(m[1]!));
  const url = urls.find((u) => {
    const sub = u.hostname.split(".")[0]!;
    return env === "staging" ? sub.endsWith("-staging") : sub === "learn-mcp-step-18";
  });
  if (!url) throw new Error(`No ${env} BETTER_AUTH_URL in wrangler.jsonc.`);
  return url.origin;
}

const origin = originOf(target);
let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures += 1;
}

function rpc(method: string, params: Record<string, unknown>, headers: Record<string, string>): Promise<Response> {
  return fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-smoke", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

/** The JSON-RPC result, from a JSON body or one SSE event. */
async function resultOf<T>(res: Response): Promise<T | undefined> {
  const text = await res.text();
  const json = text.trimStart().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  try {
    return (JSON.parse(json) as { result?: T }).result;
  } catch {
    return undefined;
  }
}

console.log(`Smoke test: ${origin}/mcp (${target})`);

const meta = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`);
const resource = meta.ok ? ((await meta.json()) as { resource?: string }).resource : undefined;
check("resource metadata", meta.ok && resource === `${origin}/mcp`, `${meta.status}`);

const noToken = await rpc("tools/list", {}, {});
check("no token is refused", noToken.status === 401, `${noToken.status}`);

const otherOrigin = await rpc("tools/list", {}, { origin: "https://attacker.example", authorization: "Bearer not-a-real-token" });
check("another web origin is refused", otherOrigin.status === 403, `${otherOrigin.status}`);

const madeUp = await rpc("tools/list", {}, { authorization: "Bearer not-a-real-token" });
check("a made-up token is refused", madeUp.status === 401, `${madeUp.status}`);

if (signedIn) {
  if (target !== "staging") throw new Error("--signed-in is for staging only: the eval user and its token live there.");
  const foreignRef = process.env.FOREIGN_ORDER_REF ?? readDevVars().get("FOREIGN_ORDER_REF");
  if (!foreignRef) throw new Error("Set FOREIGN_ORDER_REF: an order ref that exists only in the OTHER staging company.");
  const token = await refreshEvalToken();
  const auth = { authorization: `Bearer ${token}` };

  const list = await rpc("tools/list", {}, auth);
  const tools = (await resultOf<{ tools: { name: string }[] }>(list))?.tools ?? [];
  check("tools/list as the eval user", list.ok && tools.length > 0, `${tools.length} tools`);

  const who = await rpc("tools/call", { name: "whoami", arguments: {} }, auth);
  const whoResult = await resultOf<{ isError?: boolean; structuredContent?: { orgId?: string } }>(who);
  check("whoami as the eval user", who.ok && !whoResult?.isError && Boolean(whoResult?.structuredContent?.orgId));

  const foreign = await rpc("tools/call", { name: "get_order", arguments: { order_ref: foreignRef } }, auth);
  const foreignResult = await resultOf<{ isError?: boolean; _meta?: Record<string, unknown> }>(foreign);
  const errorType = foreignResult?._meta?.["stockroom/error_type"];
  check("another company's order looks like no order", foreign.ok && foreignResult?.isError === true && errorType === "not_found", `error_type ${String(errorType)}`);
}

if (failures) {
  console.log(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log("All checks passed.");
