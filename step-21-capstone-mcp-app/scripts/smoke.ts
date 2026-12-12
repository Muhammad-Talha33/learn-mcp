import { ENVIRONMENTS } from "../environments.ts";
import { mcpRequest } from "./mcp-request.ts";

// npm run smoke:staging   or   npm run smoke:production
//
// A quick check that a deployed server answers as it should, run after each
// deploy. It needs no token and no secret:
//   1. the protected-resource metadata answers 200 and names this /mcp URL;
//   2. /mcp without a token answers 401 (the server asks for sign-in);
//   3. /mcp from another web origin answers 403 (step 16's Origin check);
//   4. /mcp with a made-up token answers 401.
// The signed-in checks (tools, screens, a purchase order through approval,
// the cross-tenant check) are done by hand in Claude and ChatGPT: the
// 25-prompt table and the live tests in NOTES.md.

const target = process.argv[2];
if (target !== "staging" && target !== "production") {
  console.error("Usage: node scripts/smoke.ts <staging|production>");
  process.exit(1);
}
const env = ENVIRONMENTS[target];
const origin = new URL(env.url).origin;
let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures += 1;
}

// Headers and body as a real client sends them (scripts/mcp-request.ts).
function rpc(method: string, params: Record<string, unknown>, headers: Record<string, string>): Promise<Response> {
  const request = mcpRequest(method, params, "stockroom-smoke");
  return fetch(`${origin}/mcp`, { method: "POST", headers: { ...request.headers, ...headers }, body: request.body });
}

console.log(`Smoke test: ${origin}/mcp (${env.worker})`);

const meta = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`);
const resource = meta.ok ? ((await meta.json()) as { resource?: string }).resource : undefined;
check("resource metadata", meta.ok && resource === `${origin}/mcp`, `${meta.status}`);

const noToken = await rpc("tools/list", {}, {});
check("no token is refused", noToken.status === 401, `${noToken.status}`);

const otherOrigin = await rpc("tools/list", {}, { origin: "https://attacker.example", authorization: "Bearer not-a-real-token" });
check("another web origin is refused", otherOrigin.status === 403, `${otherOrigin.status}`);

const madeUp = await rpc("tools/list", {}, { authorization: "Bearer not-a-real-token" });
check("a made-up token is refused", madeUp.status === 401, `${madeUp.status}`);

console.log(failures ? `${failures} check(s) failed.` : "All checks passed.");
process.exit(failures ? 1 : 0);
