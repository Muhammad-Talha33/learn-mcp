import { execFileSync } from "node:child_process";
import { join } from "node:path";

// Runs the project's pinned Cloudflare CLI (node_modules/cf) with an argument
// list and no shell, so values with & or ? can't be misread as shell syntax.
// The command is printed first, unless it carries a secret (`quiet`), so you
// always see what ran. cf reads CLOUDFLARE_API_TOKEN (CI) or your
// `cf auth login` session itself; nothing here reads or prints a token.

const CF = join(import.meta.dirname, "..", "node_modules", "cf", "bin", "cf");

export function cf(args: string[], options: { quiet?: boolean; capture?: boolean } = {}): string {
  if (!options.quiet) console.log(`> cf ${args.join(" ")}`);
  const out = execFileSync(process.execPath, [CF, ...args], {
    encoding: "utf8",
    stdio: ["ignore", options.capture ? "pipe" : "inherit", "inherit"],
    // Captured output is parsed, so ask for plain text: on GitHub Actions cf
    // colours its output, and ANSI codes broke the version id match (CI run #3).
    ...(options.capture ? { env: { ...process.env, NO_COLOR: "1" } } : {}),
  });
  return out ?? "";
}

/** Runs a cf command that prints JSON and returns the parsed result. */
export function cfJson<T>(args: string[]): T {
  return JSON.parse(cf(args, { capture: true })) as T;
}
