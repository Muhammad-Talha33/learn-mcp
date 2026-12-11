import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEPLOYED, NOT_CREATED_YET } from "../environments.ts";
import { cf } from "./cf.ts";

// npm run deploy:first
//
// The FIRST deploy of learn-mcp-step-20, with its two secrets. You run it in
// your own terminal (secret values never pass through a chat).
// cloudflare.config.ts declares BETTER_AUTH_SECRET and CONFIRMATION_SECRET,
// and a new Worker has neither yet, while `cf workers secrets update` needs the
// Worker to exist. So this script makes two new random 32-byte values, writes
// them to a file only you can read in a fresh temporary folder, deploys with
// `cf deploy --secrets-file`, and deletes the folder, whatever happens. The
// values are never printed or kept: nothing needs them again (to rotate one,
// see SECURITY.md).
//
// Step 20 also declares STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET. The first
// deploy gives them inert placeholders (no Stripe call can succeed with them,
// and no webhook can pass the signature check), because the real test-mode
// values come from your Stripe dashboard: you set them right after this deploy
// with `npx cf workers secrets update ...` (NOTES.md, "Resources").
//
// Every later deploy (npm run deploy) keeps the Worker's secrets as they are.

if (DEPLOYED.d1.id === NOT_CREATED_YET || DEPLOYED.kvId === NOT_CREATED_YET.replaceAll("-", "")) {
  throw new Error("Put the new D1 and KV ids in environments.ts before the first deploy.");
}

const dir = mkdtempSync(join(tmpdir(), "stockroom-secrets-"));
const file = join(dir, "secrets.json");
try {
  const secret = () => randomBytes(32).toString("base64url");
  writeFileSync(file, JSON.stringify({
      BETTER_AUTH_SECRET: secret(),
      CONFIRMATION_SECRET: secret(),
      STRIPE_SECRET_KEY: "rk_test_not_set_yet",
      STRIPE_WEBHOOK_SECRET: `whsec_not_set_yet_${secret()}`,
    }), { mode: 0o600 });
  cf(["deploy", "--mode", "production", "--no-provision", "--secrets-file", file, "--message", `First deploy of ${DEPLOYED.worker}`]);
  console.log(`Deployed ${DEPLOYED.worker} with new BETTER_AUTH_SECRET and CONFIRMATION_SECRET (Stripe secrets are placeholders until you set them): ${DEPLOYED.url}/mcp`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
