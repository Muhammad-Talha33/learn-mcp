// The retrieval eval: does search_sales_policy find the right rule, and does
// it abstain when it should?
//   npm run eval:retrieval                          the test embedder (what CI runs)
//   npm run eval:retrieval -- --embedder workers-ai the real model (needs the Workers AI token in .env)
//   npm run eval:retrieval -- --check               also fail if a score drops below evals/baseline.json
//   npm run eval:retrieval -- --threshold 0.6       try another threshold without changing the code
//
// It runs the real thing against real Postgres with pgvector: a throwaway
// database on TEST_DATABASE_URL (the step-08-test branch locally, a pgvector
// container in CI) with every migration applied, both companies' policies
// loaded, and each question searched AS stockroom_app with the company set,
// through the same searchPolicies() the tool calls. So it measures what the
// server does, row-level security included, and drops the database at the end.
//
// Two scores, from evals/retrieval.json:
//   found      the expected document and line is among the passages returned
//              (top three, at or above the threshold), out of the answerable ones;
//   abstained  the search abstained, out of the questions the policies don't cover.
// It also prints each question's best similarity and a sweep of thresholds,
// which is how the threshold in src/embeddings.ts was chosen (NOTES.md).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Query } from "../src/db.ts";
import { type Embedder, testEmbedder } from "../src/embeddings.ts";
import { type EmbeddedDocument, type FoundPassage, embedDocument, nearestPassages, replaceDocument } from "../src/policies.ts";
import { connect } from "./migrations.ts";
import { type PolicySet, isPolicySet, readPolicySet } from "./policy-sets.ts";
import { createTestDatabase, dropTestDatabase } from "./test-database.ts";
import { restEmbedder } from "./workers-ai.ts";

interface Question {
  company: PolicySet;
  question: string;
  expect: { document: string; line: number } | "abstain";
}

const args = process.argv.slice(2);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const embedderName = option("--embedder") ?? "test";
if (embedderName !== "test" && embedderName !== "workers-ai") throw new Error("--embedder is test or workers-ai");
const check = args.includes("--check");

const embedder: Embedder = embedderName === "test" ? testEmbedder : restEmbedder();
const threshold = option("--threshold") ? Number(option("--threshold")) : embedder.thresholds.policy;
if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new Error("--threshold is a number from 0 to 1");

const evalsDir = join(import.meta.dirname, "..", "evals");
const { questions } = JSON.parse(readFileSync(join(evalsDir, "retrieval.json"), "utf8")) as { questions: Question[] };
for (const q of questions) if (!isPolicySet(q.company)) throw new Error(`unknown company ${q.company}`);

/** Each sample company gets an id of its own in the throwaway database. */
const orgFor = (set: PolicySet) => `eval-${set}`;

/** Runs work in one transaction as `url`'s role, with the company set, as forTenant() does. */
async function asCompany<T>(url: string, org: string, work: (query: Query) => Promise<T>): Promise<T> {
  const client = connect(url);
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
    const query: Query = async (sql, params = []) => (await client.query(sql, params)).rows as never;
    const result = await work(query);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

const db = await createTestDatabase();
let failed = false;
try {
  // Load both companies' policies, as the owner, each with its company set.
  const companies = [...new Set(questions.map((q) => q.company))];
  const contents = new Map<PolicySet, Set<string>>();
  for (const set of companies) {
    const files = readPolicySet(set);
    const docs: EmbeddedDocument[] = [];
    for (const file of files) docs.push(await embedDocument(embedder, file.documentId, file.title, file.text));
    await asCompany(db.ownerUrl, orgFor(set), async (query) => {
      for (const doc of docs) await replaceDocument(query, orgFor(set), "eval", doc);
    });
    contents.set(set, new Set(docs.flatMap((d) => d.passages.map((p) => p.content))));
  }

  // Search every question as the connector role, nearest three before any threshold.
  const results: { q: Question; nearest: FoundPassage[] }[] = [];
  const vectors = await embedder.embed(questions.map((q) => q.question));
  for (const [i, q] of questions.entries()) {
    const nearest = await asCompany(db.connectorUrl, orgFor(q.company), (query) =>
      nearestPassages(query, orgFor(q.company), vectors[i] as number[]),
    );
    // Isolation, checked on every question: each passage must be one of this company's rules.
    for (const p of nearest) {
      if (!contents.get(q.company)?.has(p.content)) {
        console.error(`LEAK: ${q.company} got a passage that isn't one of its rules: ${p.content}`);
        failed = true;
      }
    }
    results.push({ q, nearest });
  }

  const score = (t: number) => {
    let found = 0;
    let abstained = 0;
    for (const { q, nearest } of results) {
      const kept = nearest.filter((p) => p.similarity >= t);
      if (q.expect === "abstain") {
        if (!kept.length) abstained++;
      } else {
        const { document, line } = q.expect;
        if (kept.some((p) => p.document_id === document && p.line === line)) found++;
      }
    }
    return { found, abstained };
  };

  const answerable = questions.filter((q) => q.expect !== "abstain").length;
  const offTopic = questions.length - answerable;

  console.log(`\nRetrieval eval, ${embedder.name} embedder, threshold ${threshold}\n`);
  for (const { q, nearest } of results) {
    const kept = nearest.filter((p) => p.similarity >= threshold);
    const top = nearest.map((p) => `${p.document_id}:${p.line} ${p.similarity.toFixed(3)}`).join(", ");
    let verdict: string;
    if (q.expect === "abstain") verdict = kept.length ? "MISS (should abstain)" : "ok (abstained)";
    else {
      const { document, line } = q.expect;
      verdict = kept.some((p) => p.document_id === document && p.line === line)
        ? "ok"
        : `MISS (wanted ${document}:${line}${kept.length ? "" : ", abstained"})`;
    }
    console.log(`${verdict.padEnd(34)} [${q.company}] ${q.question}\n${"".padEnd(34)} top 3: ${top}`);
  }

  const { found, abstained } = score(threshold);
  console.log(`\nFound in the top three: ${found} of ${answerable}`);
  console.log(`Correct abstentions:    ${abstained} of ${offTopic}`);

  console.log("\nThreshold sweep (found / abstained):");
  for (let t = 0.2; t <= 0.81; t += 0.05) {
    const s = score(t);
    console.log(`  ${t.toFixed(2)}  ${s.found}/${answerable}  ${s.abstained}/${offTopic}`);
  }

  if (check) {
    const baseline = JSON.parse(readFileSync(join(evalsDir, "baseline.json"), "utf8")) as Record<string, { found: number; abstained: number }>;
    const floor = baseline[embedder.name];
    if (!floor) throw new Error(`evals/baseline.json has no entry for ${embedder.name}`);
    if (found < floor.found || abstained < floor.abstained) {
      console.error(`\nFAIL: below the baseline for ${embedder.name} (found ${floor.found}, abstained ${floor.abstained}).`);
      failed = true;
    } else {
      console.log(`\nAt or above the baseline for ${embedder.name} (found ${floor.found}, abstained ${floor.abstained}).`);
    }
  }
} finally {
  for (const each of db.all) await dropTestDatabase(each.name);
}
if (failed) process.exit(1);
