import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type EvalFile, resultsTable } from "./eval-score.ts";

// npm run evals: the tool-choice evals (evals/prompts.json), from step 17,
// run against the deployed server (learn-mcp-step-20). The step 19 dashboard
// prompts are in evals/dashboard-prompts.md and are run by hand.
//
//   npm run evals -- --manual   writes evals/manual-run.md: all 30 prompts as
//                               one list to paste into claude.ai and ChatGPT,
//                               and a results table to fill in by hand.
//
// The automated run through the Claude API's MCP connector is added in
// scripts/evals-connector.ts once its package is approved (see NOTES.md).

const evalsDir = join(import.meta.dirname, "..", "evals");
const file = JSON.parse(readFileSync(join(evalsDir, "prompts.json"), "utf8")) as EvalFile;

function manual(): void {
  const list = file.prompts
    .map((p) => `${p.id}. ${p.prompt.includes("\n") ? p.prompt.replaceAll("\n", "\n   ") : p.prompt}`)
    .join("\n");
  const doc = [
    "# Step 19 evals: manual run (step 17 tool-choice prompts)",
    "",
    "Paste each prompt into a new chat in claude.ai (the Stockroom 19 connector on) and in ChatGPT (the same server as a custom MCP server). For each one, write the tool the model called first, and pass or fail against the expected tool. Write prompts (E25 to E30) change data: confirm only in a test company.",
    "",
    "## Prompts",
    "",
    "```text",
    list,
    "```",
    "",
    "## Results",
    "",
    resultsTable(file.prompts, new Map(), ["Claude: tool called", "Claude: pass?", "ChatGPT: tool called", "ChatGPT: pass?"]),
    "",
  ].join("\n");
  writeFileSync(join(evalsDir, "manual-run.md"), doc);
  console.log(`Wrote evals/manual-run.md: ${file.prompts.length} prompts and a results table to fill in.`);
}

const mode = process.argv.includes("--manual") ? "manual" : "connector";
if (mode === "manual") {
  manual();
} else {
  const { runConnector } = await import("./evals-connector.ts");
  await runConnector(file, evalsDir);
}
