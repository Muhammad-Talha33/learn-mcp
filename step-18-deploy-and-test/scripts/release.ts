import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Step 18: a gradual production release with Wrangler versions (RELEASE.md).
//
//   npm run release -- start <tag> "<message>" [percent]
//       uploads the current code as a new version of learn-mcp-step-18
//       (wrangler versions upload: built, stored, serving nobody yet), then
//       deploys it beside the live version at <percent> (default 10) with
//       wrangler versions deploy. The rest of the traffic stays on the old one.
//   npm run release -- promote <version-id> "<message>"
//       the new version to 100 percent.
//   npm run release -- status
//       what production serves now (wrangler deployments status).
// A rollback is not here on purpose: it is one command, run by a person
// (npm run release:rollback -- <version-id> --message "..."; RELEASE.md).
//
// Every command is printed before it runs. In CI (GITHUB_OUTPUT set), the
// version ids also go to the job's outputs, so the promote job knows which
// version to raise. No secret is read or printed here: Wrangler reads
// CLOUDFLARE_API_TOKEN itself.

const ENV = "production";
const wrangler = join(import.meta.dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");

function run(args: string[], extraEnv: Record<string, string> = {}): string {
  console.log(`> wrangler ${args.join(" ")}`);
  return execFileSync(process.execPath, [wrangler, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
    stdio: ["ignore", "pipe", "inherit"],
  });
}

interface Deployment {
  versions: { version_id: string; percentage: number }[];
}

function status(): Deployment {
  return JSON.parse(run(["deployments", "status", "--env", ENV, "--json"])) as Deployment;
}

function output(name: string, value: string): void {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

const [command, ...rest] = process.argv.slice(2);

if (command === "status") {
  console.log(JSON.stringify(status(), null, 2));
} else if (command === "start") {
  const [tag, message, percentText = "10"] = rest;
  const percent = Number(percentText);
  if (!tag || !message || !Number.isInteger(percent) || percent < 1 || percent > 99) {
    throw new Error('Usage: npm run release -- start <tag> "<message>" [1-99]');
  }
  const live = status().versions;
  if (live.length !== 1 || live[0]!.percentage !== 100) {
    throw new Error("Production is already split between versions. Promote or roll back the last release first.");
  }
  const previous = live[0]!.version_id;

  // Wrangler writes one JSON line per result to this file; the upload's line
  // holds the new version id, so nothing has to be scraped from its output.
  const dir = mkdtempSync(join(tmpdir(), "wrangler-output-"));
  const file = join(dir, "output.jsonl");
  try {
    process.stdout.write(run(["versions", "upload", "--env", ENV, "--tag", tag, "--message", message], { WRANGLER_OUTPUT_FILE_PATH: file }));
    const upload = readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type?: string; version_id?: string })
      .find((entry) => entry.type === "version-upload");
    const next = upload?.version_id;
    if (!next) throw new Error("The upload didn't report a version id.");
    process.stdout.write(
      run(["versions", "deploy", `${next}@${percent}%`, `${previous}@${100 - percent}%`, "--env", ENV, "--message", `${message} (${percent}%)`, "--yes"]),
    );
    console.log(`Release started: ${next} at ${percent}%, ${previous} at ${100 - percent}%.`);
    console.log(`Watch it (RELEASE.md), then: npm run release -- promote ${next} "<message>"`);
    console.log(`Or roll back:               npm run release:rollback -- ${previous} --message "<why>"`);
    output("new_version", next);
    output("previous_version", previous);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
} else if (command === "promote") {
  const [version, message] = rest;
  if (!version || !/^[0-9a-f-]{36}$/.test(version) || !message) {
    throw new Error('Usage: npm run release -- promote <version-id> "<message>"');
  }
  process.stdout.write(run(["versions", "deploy", `${version}@100%`, "--env", ENV, "--message", message, "--yes"]));
  console.log(`Promoted ${version} to 100%.`);
} else {
  console.error('Usage: npm run release -- <start <tag> "<message>" [percent] | promote <version-id> "<message>" | status>');
  process.exit(1);
}
