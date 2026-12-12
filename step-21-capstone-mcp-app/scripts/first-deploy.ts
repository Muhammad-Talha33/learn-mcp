import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENVIRONMENTS, missingIds } from "../environments.ts";
import { cf } from "./cf.ts";

// npm run deploy:first:staging   or   npm run deploy:first:production
//
// The FIRST deploy of one Worker, with its two secrets. You run it in your own
// terminal (secret values never pass through a chat). cloudflare.config.ts
// declares BETTER_AUTH_SECRET and CONFIRMATION_SECRET, and a new Worker has
// neither yet, while `cf workers secrets update` needs the Worker to exist.
// So this script makes two new random 32-byte values, writes them to a file
// only you can read in a fresh temporary folder, deploys with
// `cf deploy --secrets-file`, and deletes the folder, whatever happens. The
// values are never printed or kept: nothing needs them again (to rotate one,
// see SECURITY.md). Staging and production get different values.
//
// Every later deploy (npm run deploy:staging / deploy:production) keeps the
// Worker's secrets as they are.

const target = process.argv[2];
if (target !== "staging" && target !== "production") {
  console.error("Usage: node scripts/first-deploy.ts <staging|production>");
  process.exit(1);
}
const env = ENVIRONMENTS[target];
const missing = missingIds(target);
if (missing.length) throw new Error(`Put the ${missing.join(", ")} id(s) for ${env.worker} in environments.ts before its first deploy.`);

const dir = mkdtempSync(join(tmpdir(), "stockroom-secrets-"));
const file = join(dir, "secrets.json");
try {
  const secret = () => randomBytes(32).toString("base64url");
  writeFileSync(file, JSON.stringify({ BETTER_AUTH_SECRET: secret(), CONFIRMATION_SECRET: secret() }), { mode: 0o600 });
  cf(["deploy", "--mode", target, "--no-provision", "--secrets-file", file, "--message", `First deploy of ${env.worker}`]);
  console.log(`Deployed ${env.worker} with new BETTER_AUTH_SECRET and CONFIRMATION_SECRET: ${env.url}/mcp`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
