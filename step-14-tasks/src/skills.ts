import type { McpServer } from "@modelcontextprotocol/server";
import { type Skill, type SkillSource, SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
// Built by `npm run build:skills` (scripts/build-skills.ts) from skills/: the
// shared skills' files, bundled into the Worker because it can't read files.
import { SKILL_FILES } from "../dist/skills/bundles";
import { readPlaybook, renderPlaybookSkill } from "./playbook";
import { type Tenant, logFields } from "./tenant";
import type { TenantData } from "./tenant-router";

// Skills over MCP (step 10): the io.modelcontextprotocol/skills extension.
//
// What the SDK's SkillsExtension does for us: it declares the extension in
// the server's capabilities, answers skills/list and skills/get, serves every
// skill file through resources/read on a skill:// template, computes nothing
// we have to trust blindly (it re-checks each entry we hand it: frontmatter
// rules, that the manifest lists SKILL.md, that the name matches the folder),
// and adds ttlMs and cacheScope to every list, get and read result.
//
// What we still decide, in the SkillSource below:
//   - which skills this caller sees. Everyone gets the shared
//     monthly-sales-review skill. The company-playbook skill is built for the
//     caller's company only, from the tenant resolved from the token, on every
//     request. Its URI is the same for every company, and there is no URI or
//     argument that names a company, so no request can ask for someone else's.
//   - the cache scope: "private" with a ttl of 0, for every result. The
//     playbook differs per company under one URI, so a shared (public) cache
//     keyed on that URI would hand one company's playbook to the next caller.
//     The shared skill is the same for everyone, but the list it appears in
//     is per company, and one scope for the whole extension keeps that simple.
//   - the manifest's digests. skillEntry() hashes the exact bytes we serve,
//     so when an admin changes the playbook, its SKILL.md digest changes and a
//     client that approved the old content asks the user again. The extension
//     has no version field; the digests are the version a client checks.
//
// Skills are optional. A client without the extension never calls these
// methods and still gets every tool, and get_company_playbook returns the
// same playbook as plain tool output.

const BASE_URI = "skill://stockroom/";
export const SKILL_URIS = {
  monthlySalesReview: `${BASE_URI}monthly-sales-review/SKILL.md`,
  companyPlaybook: `${BASE_URI}company-playbook/SKILL.md`,
} as const;

/** Every result that can depend on the caller is private: per user, never shared. */
const CACHE_HINT = { ttlMs: 0, cacheScope: "private" } as const;

interface BuiltSkill {
  entry: Skill;
  /** File contents by URI. */
  files: Map<string, string>;
}

async function build(name: string, files: Record<string, string>): Promise<BuiltSkill> {
  const entry = await skillEntry(name, files, { baseUri: BASE_URI });
  const byUri = new Map(Object.entries(files).map(([path, text]) => [`${BASE_URI}${name}/${path}`, text]));
  return { entry, files: byUri };
}

/** The skills one caller may see, built for this request only. */
function sourceFor(data: TenantData, tenant: Tenant): SkillSource {
  // Built at most once per request, on first use; nothing outlives the request.
  let shared: Promise<BuiltSkill[]> | undefined;
  let playbook: Promise<BuiltSkill> | undefined;

  const sharedSkills = () =>
    (shared ??= Promise.all(Object.entries(SKILL_FILES).map(([name, files]) => build(name, files))));
  // The caller's company's playbook, from Neon through the tenant router, so
  // an enterprise company's playbook comes from its own database.
  const companyPlaybook = () =>
    (playbook ??= readPlaybook(data, tenant).then((p) => build("company-playbook", { "SKILL.md": renderPlaybookSkill(p) })));

  /** Only the skill a URI needs, so reading the shared skill never touches the database. */
  const skillFor = async (uri: string): Promise<BuiltSkill | undefined> => {
    if (uri.startsWith(`${BASE_URI}company-playbook/`)) return companyPlaybook();
    return (await sharedSkills()).find((s) => s.files.has(uri) || s.entry.uri === uri);
  };

  return {
    async list() {
      const all = [...(await sharedSkills()), await companyPlaybook()];
      console.log(JSON.stringify({ ...logFields(tenant), event: "skills_list", skills: all.length }));
      return { skills: all.map((s) => s.entry) };
    },
    async get(uri) {
      const skill = await skillFor(uri);
      return skill?.entry.uri === uri ? skill.entry : undefined;
    },
    async read(uri) {
      const text = (await skillFor(uri))?.files.get(uri);
      return text === undefined ? undefined : { text, mimeType: "text/markdown" };
    },
  };
}

/** Serves the shared and per-company skills on this request's server. */
export function registerSkills(server: McpServer, data: TenantData, tenant: Tenant): void {
  new SkillsExtension({ source: sourceFor(data, tenant), baseUri: BASE_URI, cacheHint: CACHE_HINT }).attach(server);
}
