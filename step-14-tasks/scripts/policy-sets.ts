// The sample sales policies in policies/<set>/*.md, for npm run embed and the
// retrieval eval. Each file is one document: its name is the document id
// (discounts.md → discounts), its first "# " line is the title, and every
// other non-empty line is one rule (src/policies.ts splits them the same way
// the add_policy_document tool does, so a rule's line is its line in the file).
//
//   chenab   Chenab Distributors: reps may give up to 15 percent off
//   potohar  Potohar Traders: reps may give up to 10 percent off, nothing to new customers
// Two companies with different rules for the same questions, so a search that
// returned the other company's rule would give a visibly wrong answer.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const POLICY_SETS = ["chenab", "potohar"] as const;
export type PolicySet = (typeof POLICY_SETS)[number];

export interface PolicyFile {
  documentId: string;
  title: string;
  text: string;
}

export function isPolicySet(name: string): name is PolicySet {
  return (POLICY_SETS as readonly string[]).includes(name);
}

export function readPolicySet(set: PolicySet): PolicyFile[] {
  const dir = join(import.meta.dirname, "..", "policies", set);
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => {
      const text = readFileSync(join(dir, name), "utf8");
      const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim();
      if (!title) throw new Error(`policies/${set}/${name} needs a "# Title" line`);
      return { documentId: name.replace(/\.md$/, ""), title, text };
    });
}
