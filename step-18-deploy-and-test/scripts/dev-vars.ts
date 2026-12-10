import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Reads and updates .dev.vars (git-ignored) for the eval scripts. Values are
// never printed: callers get them back as strings and pass them straight to
// the API or the MCP server.

export const DEV_VARS = join(import.meta.dirname, "..", ".dev.vars");

export function readDevVars(): Map<string, string> {
  const vars = new Map<string, string>();
  if (!existsSync(DEV_VARS)) return vars;
  for (const line of readFileSync(DEV_VARS, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    let value = match[2]!;
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    vars.set(match[1]!, value);
  }
  return vars;
}

/** Sets or replaces each name in .dev.vars, keeping every other line as it is. */
export function writeDevVars(updates: Record<string, string>): void {
  const lines = existsSync(DEV_VARS) ? readFileSync(DEV_VARS, "utf8").split(/\r?\n/) : [];
  const pending = new Map(Object.entries(updates));
  const out = lines.map((line) => {
    const name = /^\s*([A-Z0-9_]+)\s*=/.exec(line)?.[1];
    if (name && pending.has(name)) {
      const value = pending.get(name)!;
      pending.delete(name);
      return `${name}=${value}`;
    }
    return line;
  });
  while (out.length && out[out.length - 1] === "") out.pop();
  for (const [name, value] of pending) out.push(`${name}=${value}`);
  writeFileSync(DEV_VARS, out.join("\n") + "\n");
}

/**
 * The staging server's origin: env.staging's BETTER_AUTH_URL in wrangler.jsonc
 * (or EVAL_SERVER_URL in .dev.vars). Step 18: the evals and their token are
 * always for staging, never production, so the top-level (dev) and production
 * URLs are skipped on purpose.
 */
export function stagingOrigin(vars: Map<string, string>): string {
  const override = vars.get("EVAL_SERVER_URL");
  if (override) return new URL(override).origin;
  const config = readFileSync(join(import.meta.dirname, "..", "wrangler.jsonc"), "utf8");
  const urls = [...config.matchAll(/"BETTER_AUTH_URL"\s*:\s*"([^"]+)"/g)].map((m) => m[1]!);
  const url = urls.find((each) => new URL(each).hostname.split(".")[0]!.endsWith("-staging"));
  if (!url) throw new Error("No staging BETTER_AUTH_URL in wrangler.jsonc (env.staging.vars).");
  return new URL(url).origin;
}
