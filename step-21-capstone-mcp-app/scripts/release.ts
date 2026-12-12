import { appendFileSync } from "node:fs";
import { ENVIRONMENTS } from "../environments.ts";
import { cf } from "./cf.ts";

// Step 21: what production serves, and how to roll it back (RELEASE.md).
//
//   npm run release -- status
//       the traffic split of learn-mcp-step-21's newest deployment.
//   npm run release -- rollback <version-id> [--force]
//       that earlier version back to 100 percent. cf has no rollback command:
//       a rollback is a deployment of the old version at 100 percent
//       (cf workers deployments create --strategy percentage). Cloudflare
//       refuses one that crosses a secret change or a Durable Object class
//       change; --force passes --bypass-deployment-checks, for the secret case
//       only, after you have checked the old version works with today's secrets.
//   npm run release -- previous
//       CI only, before a production deploy: writes the live version and its
//       rollback command to the job summary.
//
// The JSON for --versions is built here, so nobody types it into PowerShell
// (which strips its quotes). Every command is printed before it runs. No
// secret is read or printed: cf reads CLOUDFLARE_API_TOKEN (CI) or your
// `cf auth login` session itself. Adapted from step 18, without its gradual
// release: step 21 deploys production at 100% after your approval.

const WORKER = ENVIRONMENTS.production.worker;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Split {
  version_id: string;
  percentage: number;
}

/** The traffic split of production's newest deployment. */
function liveSplit(): Split[] {
  const out = cf(["workers", "deployments", "list", "--worker", WORKER], { capture: true });
  const parsed = JSON.parse(out) as unknown;
  // The reply is the API's result: { deployments: [...] }, or the list itself.
  const list = (Array.isArray(parsed) ? parsed : (parsed as { deployments?: unknown[] }).deployments) as
    | { created_on?: string; versions?: Split[] }[]
    | undefined;
  if (!list?.length) throw new Error(`${WORKER} has no deployment yet.`);
  const newest = [...list].sort((a, b) => (b.created_on ?? "").localeCompare(a.created_on ?? ""))[0]!;
  return newest.versions ?? [];
}

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const [command, ...rest] = args.filter((a) => !a.startsWith("--"));

if (command === "status") {
  console.log(JSON.stringify(liveSplit(), null, 2));
} else if (command === "previous") {
  const live = liveSplit();
  const lines = [
    "### Production before this deploy",
    "",
    ...live.map((s) => `- \`${s.version_id}\` at ${s.percentage}%`),
    "",
    "To roll back, from step-21-capstone-mcp-app on your machine (RELEASE.md):",
    "",
    "```text",
    `npm run release -- rollback ${live.find((s) => s.percentage === 100)?.version_id ?? "<version-id>"}`,
    "```",
    "",
  ];
  console.log(lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
} else if (command === "rollback") {
  const version = rest[0];
  if (!version || !UUID.test(version)) throw new Error("Usage: npm run release -- rollback <version-id> [--force]");
  const split: Split[] = [{ version_id: version, percentage: 100 }];
  cf([
    "workers", "deployments", "create",
    "--worker", WORKER,
    "--strategy", "percentage",
    "--versions", JSON.stringify(split),
    ...(flags.has("--force") ? ["--bypass-deployment-checks"] : []),
  ]);
  console.log(`Rolled back: ${version} serves 100% of ${WORKER}. Run npm run smoke:production, then record it in NOTES.md and RELEASE.md.`);
} else {
  console.error("Usage: npm run release -- <status | rollback <version-id> [--force] | previous>");
  process.exit(1);
}
