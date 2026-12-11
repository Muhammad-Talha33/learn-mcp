import { stripVTControlCharacters } from "node:util";

// The new version's id from `cf workers versions create` output. cf prints it
// as "Worker Version ID: <id>". Not the first id in the output: the bindings
// table above it holds the D1 database's id. On GitHub Actions cf colours its
// output, so ANSI codes can sit between "ID:" and the id (CI run #3); they are
// stripped first. scripts/cf.ts also asks for plain text with NO_COLOR.
export function versionIdFrom(output: string): string | undefined {
  return /Worker Version ID:\s*([0-9a-f-]{36})/i.exec(stripVTControlCharacters(output))?.[1];
}
