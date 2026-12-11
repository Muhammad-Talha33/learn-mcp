// Scoring for the tool-choice evals (evals/prompts.json), shared by
// scripts/evals.ts and its tests. Pure functions only: no Node or Workers
// APIs, so the tests can import it inside workerd.

export type PromptKind = "read" | "refusal" | "none" | "write";

export interface EvalPrompt {
  id: string;
  kind: PromptKind;
  prompt: string;
  /** The tool a good model calls first, or null for "no tool". */
  expect: string | null;
  /** Other tools that are also a right first call. */
  accept?: string[];
  /** Argument values the call should carry. A string starting with ~ is a case-insensitive pattern. */
  args?: Record<string, string | number | boolean>;
  /** The answer should show a widget (MCP Apps). Checked by hand in the clients. */
  widget?: boolean;
  note?: string;
}

export interface EvalFile {
  about: string;
  prompts: EvalPrompt[];
}

/** One tool call the model made, as the connector reports it. */
export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
}

export type Verdict = "pass" | "wrong_tool" | "wrong_args" | "missed" | "unexpected_call";

export interface Score {
  id: string;
  verdict: Verdict;
  /** The first tool called, or null. */
  called: string | null;
  detail: string;
}

/** Whether the prompt runs in the automated connector run (never a write). */
export function runsInConnector(prompt: EvalPrompt): boolean {
  return prompt.kind !== "write";
}

function argMatches(want: string | number | boolean, got: unknown): boolean {
  if (typeof want === "string" && want.startsWith("~")) {
    return typeof got === "string" && got.toLowerCase().includes(want.slice(1).toLowerCase());
  }
  return got === want;
}

/** Scores the model's first tool call against the prompt's expectation. */
export function scorePrompt(prompt: EvalPrompt, calls: ToolCall[]): Score {
  const first = calls[0] ?? null;
  const called = first?.name ?? null;
  if (prompt.expect === null) {
    return called === null
      ? { id: prompt.id, verdict: "pass", called, detail: "no tool, as expected" }
      : { id: prompt.id, verdict: "unexpected_call", called, detail: `called ${called}; expected no tool` };
  }
  if (!first) return { id: prompt.id, verdict: "missed", called, detail: `no tool; expected ${prompt.expect}` };
  if (first.name !== prompt.expect) {
    return (prompt.accept ?? []).includes(first.name)
      ? { id: prompt.id, verdict: "pass", called, detail: `${first.name} (also accepted)` }
      : { id: prompt.id, verdict: "wrong_tool", called, detail: `called ${first.name}; expected ${prompt.expect}` };
  }
  const wrong = Object.entries(prompt.args ?? {}).filter(([key, want]) => !argMatches(want, first.input[key]));
  if (wrong.length) {
    return { id: prompt.id, verdict: "wrong_args", called, detail: `wrong ${wrong.map(([k]) => k).join(", ")}` };
  }
  return { id: prompt.id, verdict: "pass", called, detail: "right tool and arguments" };
}

/** A results table in Markdown, for evals/results.md and NOTES.md. */
export function resultsTable(prompts: EvalPrompt[], scores: Map<string, Score>, columns: string[] = []): string {
  const head = ["ID", "Kind", "Prompt", "Expected tool", ...(columns.length ? columns : ["Called", "Result"])];
  const rows = prompts.map((p) => {
    const s = scores.get(p.id);
    const prompt = p.prompt.split("\n")[0]!.replaceAll("|", "\\|");
    const expected = p.expect === null ? "(none)" : p.expect + (p.accept?.length ? ` (or ${p.accept.join(", ")})` : "");
    const cells = columns.length ? columns.map(() => " ") : [s?.called ?? (s ? "(none)" : " "), s ? (s.verdict === "pass" ? "pass" : `FAIL: ${s.detail}`) : "not run"];
    return [p.id, p.kind, prompt, expected, ...cells];
  });
  return [head, head.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
}
