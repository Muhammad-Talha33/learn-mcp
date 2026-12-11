import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";

// Runs the project's pinned Cloudflare CLI (node_modules/cf) with an argument
// list and no shell, so values with & or ? can't be misread as shell syntax.
// The command is printed first, unless it carries a secret (`quiet`), so you
// always see what ran. cf reads CLOUDFLARE_API_TOKEN (CI) or your
// `cf auth login` session itself; nothing here reads or prints a token.

const CF = join(import.meta.dirname, "..", "node_modules", "cf", "bin", "cf");

export function cf(args: string[], options: { quiet?: boolean; capture?: boolean; captureAll?: boolean } = {}): string {
  if (!options.quiet) console.log(`> cf ${args.join(" ")}`);
  if (options.captureAll) return captureAll(args);
  const out = execFileSync(process.execPath, [CF, ...args], {
    encoding: "utf8",
    stdio: ["ignore", options.capture ? "pipe" : "inherit", "inherit"],
    // Captured output is parsed, so ask for plain text: on GitHub Actions cf
    // colours its output, and ANSI codes broke the version id match (CI run #3).
    ...(options.capture ? { env: { ...process.env, NO_COLOR: "1" } } : {}),
  });
  return out ?? "";
}

/**
 * Runs cf and returns stdout and stderr together. In CI (non-interactive) cf
 * writes its messages, such as "Worker Version ID: <id>" and "result_info:",
 * to stderr, so capturing stdout alone missed the id (CI run #4). stderr is
 * still written through, so the job log shows it.
 */
function captureAll(args: string[]): string {
  const run = spawnSync(process.execPath, [CF, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NO_COLOR: "1" },
  });
  if (run.stderr) process.stderr.write(run.stderr);
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`cf ${args[0]} ${args[1] ?? ""} exited with status ${run.status ?? run.signal}.`);
  return `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
}

/** Runs a cf command that prints JSON and returns the parsed result. */
export function cfJson<T>(args: string[]): T {
  return JSON.parse(cf(args, { capture: true })) as T;
}
