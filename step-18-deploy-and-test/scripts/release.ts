import { appendFileSync } from "node:fs";
import { ENVIRONMENTS } from "../environments.ts";
import { cf, cfJson } from "./cf.ts";
import { newestWithTag, versionIdFrom, type VersionEntry } from "./version-id.ts";

// Step 18: a gradual production release with Worker versions (RELEASE.md).
//
//   npm run release -- start <tag> "<message>" [percent] [--prebuilt]
//       uploads the current code as a new version of learn-mcp-step-18
//       (cf workers versions create: built, stored, serving nobody yet), then
//       sends it <percent> of the traffic (default 10) beside the live version
//       (cf workers deployments create). The rest stays on the old version.
//       --prebuilt uploads what `cf build --mode production` already built (CI).
//   npm run release -- promote <version-id>
//       the new version to 100 percent.
//   npm run release -- rollback <version-id> [--force]
//       an earlier version back to 100 percent. cf has no rollback command
//       (Wrangler had one): a rollback is a deployment of the old version.
//       Cloudflare refuses one that crosses a secret change or a Durable
//       Object class change; --force passes --bypass-deployment-checks, for
//       the secret case only, after you have checked the old version works
//       with today's secrets.
//   npm run release -- status
//       what production serves now.
//
// Every command is printed before it runs. In CI (GITHUB_OUTPUT set), the
// version ids also go to the job's outputs, so the promote job knows which
// version to raise. No secret is read or printed here: cf reads
// CLOUDFLARE_API_TOKEN (or your cf auth login) itself.

const WORKER = ENVIRONMENTS.production.worker;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

interface Split {
  version_id: string;
  percentage: number;
}

/** The traffic split of production's newest deployment. */
function liveSplit(): Split[] {
  const out = cf(["workers", "deployments", "list", "--worker", WORKER], { capture: true });
  const parsed = JSON.parse(out) as unknown;
  // The reply is the API's result: { deployments: [...] } (newest first), or
  // the list itself.
  const list = (Array.isArray(parsed) ? parsed : (parsed as { deployments?: unknown[] }).deployments) as
    | { created_on?: string; versions?: Split[] }[]
    | undefined;
  if (!list?.length) throw new Error(`${WORKER} has no deployment yet: deploy it once with npm run deploy:production.`);
  const newest = [...list].sort((a, b) => (b.created_on ?? "").localeCompare(a.created_on ?? ""))[0]!;
  return newest.versions ?? [];
}

function deploy(split: Split[], force = false): void {
  cf([
    "workers", "deployments", "create",
    "--worker", WORKER,
    "--strategy", "percentage",
    "--versions", JSON.stringify(split),
    ...(force ? ["--bypass-deployment-checks"] : []),
  ]);
}

function output(name: string, value: string): void {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function versionArg(value: string | undefined, usage: string): string {
  if (!value || !UUID.test(value)) throw new Error(`Usage: ${usage}`);
  return value;
}

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const [command, ...rest] = args.filter((a) => !a.startsWith("--"));

if (command === "status") {
  console.log(JSON.stringify(liveSplit(), null, 2));
} else if (command === "start") {
  const [tag, message, percentText = "10"] = rest;
  const percent = Number(percentText);
  if (!tag || !message || !Number.isInteger(percent) || percent < 1 || percent > 99) {
    throw new Error('Usage: npm run release -- start <tag> "<message>" [1-99] [--prebuilt]');
  }
  const live = liveSplit();
  if (live.length !== 1 || live[0]!.percentage !== 100) {
    throw new Error("Production is already split between versions. Promote or roll back the last release first.");
  }
  const previous = live[0]!.version_id;

  const uploaded = cf(
    [
      "workers", "versions", "create",
      "--mode", "production",
      ...(flags.has("--prebuilt") ? ["--prebuilt"] : []),
      "--tag", tag,
      "--message", message,
    ],
    // stdout and stderr: in CI cf prints the id on stderr (CI run #4).
    { captureAll: true },
  );
  process.stdout.write(uploaded);
  // "Worker Version ID: <id>", colours removed (scripts/version-id.ts). If
  // cf's wording ever changes, ask for the newest version with this tag.
  let next = versionIdFrom(uploaded);
  if (!next) {
    console.log("No version id in the upload's output; looking it up by tag.");
    next = newestWithTag(cfJson<VersionEntry[]>(["workers", "versions", "list", "--worker", WORKER]), tag);
  }
  if (!next || next === previous) throw new Error("The upload didn't report a new version id, and no version has its tag.");

  deploy([
    { version_id: next, percentage: percent },
    { version_id: previous, percentage: 100 - percent },
  ]);
  console.log(`Release started: ${next} at ${percent}%, ${previous} at ${100 - percent}%.`);
  console.log(`Watch it (RELEASE.md), then: npm run release -- promote ${next}`);
  console.log(`Or roll back:               npm run release -- rollback ${previous}`);
  output("new_version", next);
  output("previous_version", previous);
} else if (command === "promote") {
  const version = versionArg(rest[0], "npm run release -- promote <version-id>");
  deploy([{ version_id: version, percentage: 100 }]);
  console.log(`Promoted ${version} to 100%.`);
} else if (command === "rollback") {
  const version = versionArg(rest[0], "npm run release -- rollback <version-id> [--force]");
  deploy([{ version_id: version, percentage: 100 }], flags.has("--force"));
  console.log(`Rolled back: ${version} serves 100% of production. Record it in NOTES.md and RELEASE.md.`);
} else {
  console.error(
    'Usage: npm run release -- <start <tag> "<message>" [percent] [--prebuilt] | promote <id> | rollback <id> [--force] | status>',
  );
  process.exit(1);
}
