import { stripVTControlCharacters } from "node:util";

// The new version's id from `cf workers versions create` output. cf prints it
// as "Worker Version ID: <id>". Not the first id in the output: the bindings
// table above it holds the D1 database's id. On GitHub Actions cf colours its
// output, so ANSI codes can sit between "ID:" and the id (CI run #3); they are
// stripped first. scripts/cf.ts also asks for plain text with NO_COLOR.
export function versionIdFrom(output: string): string | undefined {
  return /Worker Version ID:\s*([0-9a-f-]{36})/i.exec(stripVTControlCharacters(output))?.[1];
}

/** One entry of `cf workers versions list` (JSON on stdout), as far as we read it. */
export interface VersionEntry {
  id: string;
  created_on?: string;
  annotations?: Record<string, string | undefined>;
}

/**
 * The fallback when the upload's output names no id: the newest version whose
 * tag (set with --tag on upload) is this release's tag.
 */
export function newestWithTag(versions: VersionEntry[], tag: string): string | undefined {
  return versions
    .filter((v) => v.annotations?.["workers/tag"] === tag)
    .sort((a, b) => (b.created_on ?? "").localeCompare(a.created_on ?? ""))[0]?.id;
}
