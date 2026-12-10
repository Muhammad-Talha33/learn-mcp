import Anthropic from "@anthropic-ai/sdk";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readDevVars, stagingOrigin } from "./dev-vars.ts";
import { type EvalFile, type EvalPrompt, type Score, type ToolCall, resultsTable, runsInConnector, scorePrompt } from "./eval-score.ts";
import { refreshEvalToken } from "./eval-token.ts";

// The automated evals, in two parts, both against the STAGING server
// (learn-mcp-step-18) with a read-only test-user token:
//
//   Part 1, choice-only: all 30 prompts, with ALL the server's tool
//   definitions (read from its tools/list, write tools included) sent as
//   ordinary tools. The model's first tool call and its arguments are scored,
//   and nothing runs: the script never executes a tool, it only reads the
//   call the model chose.
//
//   Part 2, live: the read-only prompts with the server attached through the
//   Claude API's MCP connector, which really runs the tool the model calls.
//   Only the read-only tools are enabled (the MCP toolset turns every tool off
//   and enables those by name; test/evals proves they are exactly the server's
//   read-only tools), and the token is stockroom:read only, so a write would
//   be refused twice. Widgets aren't shown here: they're checked by hand.
//
//   npm run evals -- --estimate          count tokens (free) and print the cost; runs nothing
//   npm run evals                        both parts, first full run (refused if one is in the ledger)
//   npm run evals -- --part choice       or --part live: one part only
//   npm run evals -- --failed            rerun only the prompts that failed last time, in each part
//   npm run evals -- --only E03,E07      rerun the prompts named
//   npm run evals -- --model claude-sonnet-5-5   use another model for this run
//   npm run evals -- --part live --all-again --gate   the release gate (CI): one
//                                        full part 2 run; exit code 1 if fewer
//                                        prompts pass than evals/gate.json needs
//
// Budget (step 18: about US$6.19 of credits left, and no more can be added).
// The ledger, evals/cost-ledger.json, counts step 18's spending only:
//   - any run is refused if its expected cost is over $1 (the owner's per-run cap);
//   - each part stops after its second prompt if nothing was read from the
//     cache (the worst case);
//   - any run is refused if it could take step 18's total over $2, and stops
//     part-way if the real total reaches $2;
//   - every run's tokens and cost go to evals/cost-ledger.json (no key in it).
// --approved-over-limit lifts the $2 checks; use it only after the owner says yes.
// The release gate in CI (step-18-ci.yml) runs part 2 only, with --all-again,
// after the owner approves the production release: that approval is the yes
// for one more full part 2 run, never for going past $2.

const DEFAULT_MODEL = "claude-opus-5-5";
const MAX_TOKENS = 2048;
const RUN_LIMIT = 1;
const LEDGER_LIMIT = 2;
const BUDGET = 6.19;

// US$ per million tokens. Cache writes (5-minute cache) cost 1.25x input.
const PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
};

// Kept fixed so it caches with the tool definitions.
// Claude and ChatGPT always tell the model today's date; without it, the
// model spent its first call finding the date (E19). UTC, as the server uses.
const TODAY = `Today's date is ${new Date().toISOString().slice(0, 10)}.`;

const SYSTEM_CHOICE = [
  TODAY,
  "You are the sales assistant for a Stockroom customer company, connected to its Stockroom MCP server.",
  "Use a Stockroom tool when one fits the request; if none fits, or the request is not about Stockroom, answer without a tool.",
  "If a tool fits, call it straight away with the arguments the request gives; don't ask questions first.",
].join(" ");
const SYSTEM_LIVE = [
  TODAY,
  "You are the sales assistant for a Stockroom customer company, connected to its Stockroom MCP server.",
  "Use a Stockroom tool when one fits the request; if none fits, or the request is not about Stockroom, answer without a tool.",
  "Call at most one tool, then answer in one or two short sentences. Do not ask follow-up questions.",
].join(" ");

type Part = "choice" | "live";

interface Usage {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

interface LedgerRun {
  at: string;
  model: string;
  part: Part;
  kind: "full" | "partial";
  prompts: string[];
  usage: Usage;
  costUsd: number;
}

interface Ledger {
  budgetUsd: number;
  stopAtUsd: number;
  totalUsd: number;
  runs: LedgerRun[];
}

interface Result extends Score {
  model: string;
  at: string;
  calls: ToolCall[];
  answer: string;
  costUsd: number;
}

interface ListedTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

interface PartPlan {
  part: Part;
  prompts: EvalPrompt[];
  kind: LedgerRun["kind"];
  counts: number[];
  shared: number;
  expected: number;
  worst: number;
}

const zero = (): Usage => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });

function cost(model: string, u: Usage): number {
  const p = PRICES[model];
  if (!p) throw new Error(`No prices for ${model}; add them to PRICES first.`);
  return (u.input * p.input + u.cacheWrite * p.input * 1.25 + u.cacheRead * p.cacheRead + u.output * p.output) / 1e6;
}

const usd = (n: number): string => `$${n.toFixed(n < 1 ? 3 : 2)}`;

function readJson<T>(path: string, fallback: T): T {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : fallback;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** tools/list on the staging server, as an MCP client sends it (2026-07-28, stateless). */
async function listTools(url: string, token: string): Promise<ListedTool[]> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-evals", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`tools/list failed (${res.status})`);
  // JSON, or one SSE event whose data line holds the JSON.
  const json = text.trimStart().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  const body = JSON.parse(json) as { result?: { tools: ListedTool[] } };
  if (!body.result) throw new Error("tools/list returned no tools");
  return body.result.tools;
}

export async function runConnector(file: EvalFile, evalsDir: string): Promise<void> {
  const ledgerPath = join(evalsDir, "cost-ledger.json");
  const resultsPath: Record<Part, string> = {
    choice: join(evalsDir, "choice-results.json"),
    live: join(evalsDir, "connector-results.json"),
  };
  const ledger = readJson<Ledger>(ledgerPath, { budgetUsd: BUDGET, stopAtUsd: LEDGER_LIMIT, totalUsd: 0, runs: [] });
  const previous: Record<Part, Record<string, Result>> = {
    choice: readJson(resultsPath.choice, {}),
    live: readJson(resultsPath.live, {}),
  };
  const model = arg("--model") ?? DEFAULT_MODEL;
  const price = PRICES[model];
  if (!price) throw new Error(`Unknown model ${model}. Use ${Object.keys(PRICES).join(" or ")}.`);
  const partArg = arg("--part");
  const parts: Part[] = partArg === "choice" ? ["choice"] : partArg === "live" ? ["live"] : ["choice", "live"];

  const eligible: Record<Part, EvalPrompt[]> = { choice: file.prompts, live: file.prompts.filter(runsInConnector) };
  // The read-only tools: exactly those the read prompts expect (see test/evals).
  const readOnly = [...new Set(eligible.live.flatMap((p) => [p.expect, ...(p.accept ?? [])]).filter((t): t is string => t !== null))].sort();

  const vars = readDevVars();
  const apiKey = vars.get("ANTHROPIC_API_KEY");
  if (!apiKey) throw new Error("No ANTHROPIC_API_KEY in .dev.vars.");
  const client = new Anthropic({ apiKey });
  const origin = stagingOrigin(vars);
  const token = await refreshEvalToken();
  const listed = await listTools(`${origin}/mcp`, token);
  const asTool = (t: ListedTool): Anthropic.Beta.Messages.BetaTool => ({
    name: t.name,
    description: t.description ?? "",
    input_schema: t.inputSchema as Anthropic.Beta.Messages.BetaTool.InputSchema,
  });
  const allTools = listed.map(asTool);
  const readOnlyTools = listed.filter((t) => readOnly.includes(t.name)).map(asTool);
  // Part 1: the cache breakpoint on the system prompt covers the tools before it.
  const systemChoice: Anthropic.Beta.Messages.BetaTextBlockParam[] = [{ type: "text", text: SYSTEM_CHOICE, cache_control: { type: "ephemeral" } }];

  const mcpServers: Anthropic.Beta.Messages.BetaRequestMCPServerURLDefinition[] = [
    { type: "url", name: "stockroom", url: `${origin}/mcp`, authorization_token: token },
  ];
  const mcpToolset: Anthropic.Beta.Messages.BetaMCPToolset[] = [
    {
      type: "mcp_toolset",
      mcp_server_name: "stockroom",
      default_config: { enabled: false },
      configs: Object.fromEntries(readOnly.map((name) => [name, { enabled: true }])),
      cache_control: { type: "ephemeral" },
    },
  ];
  const messagesFor = (p: EvalPrompt): Anthropic.Beta.Messages.BetaMessageParam[] => [{ role: "user", content: p.prompt }];

  // Which prompts run in each part.
  const only = arg("--only")?.split(",").map((s) => s.trim().toUpperCase());
  if (only) {
    const unknown = only.filter((id) => !file.prompts.some((p) => p.id === id));
    if (unknown.length) throw new Error(`No such prompt: ${unknown.join(", ")}`);
  }
  const plans: PartPlan[] = [];
  for (const part of parts) {
    let prompts: EvalPrompt[];
    let kind: LedgerRun["kind"] = "partial";
    if (only) prompts = eligible[part].filter((p) => only.includes(p.id));
    else if (process.argv.includes("--failed")) prompts = eligible[part].filter((p) => previous[part][p.id] && previous[part][p.id]!.verdict !== "pass");
    else {
      prompts = eligible[part];
      kind = "full";
    }
    if (!prompts.length) continue;

    // Estimate (count_tokens is free). It doesn't take mcp_servers, so part 2
    // is counted with the same read-only definitions sent as ordinary tools:
    // close to what the connector sends the model.
    const counts: number[] = [];
    for (const p of prompts) {
      const c = await client.beta.messages.countTokens({
        model,
        tools: part === "choice" ? allTools : readOnlyTools,
        system: part === "choice" ? SYSTEM_CHOICE : SYSTEM_LIVE,
        messages: messagesFor(p),
      });
      counts.push(c.input_tokens);
    }
    const shared = Math.max(0, Math.min(...counts) - 20); // tool definitions + system, roughly
    const out = part === "choice" ? 500 : 800; // thinking + tool call (+ answer), generously
    const turns = part === "choice" ? 1 : 2; // part 2: choose the tool, then answer from its result
    const result = part === "choice" ? 0 : 3000; // one tool result, generously
    let expected = (shared * price.input * 0.25) / 1e6; // the first cache write's extra
    let worst = 0;
    for (const n of counts) {
      const own = n - shared;
      expected += (turns * shared * price.cacheRead + (turns * own + result) * price.input + out * price.output) / 1e6;
      worst += (turns * n * price.input * 1.25 + result * price.input + out * price.output) / 1e6;
    }
    plans.push({ part, prompts, kind, counts, shared, expected, worst });
  }
  if (!plans.length) {
    console.log("Nothing to run.");
    return;
  }

  const totalExpected = plans.reduce((s, p) => s + p.expected, 0);
  const totalWorst = plans.reduce((s, p) => s + p.worst, 0);
  for (const plan of plans) {
    console.log(
      `Part ${plan.part === "choice" ? "1 (choice-only)" : "2 (live connector)"}: ${plan.prompts.length} prompt(s), ` +
        `${plan.part === "choice" ? allTools.length : readOnlyTools.length} tools, about ${plan.shared} shared tokens; ` +
        `${Math.min(...plan.counts)} to ${Math.max(...plan.counts)} input tokens per prompt. ` +
        `Expected ${usd(plan.expected)}, worst ${usd(plan.worst)}.`,
    );
  }
  // The guard stops a part after 2 prompts without cache hits, so the real
  // worst case is two uncached prompts per part plus the rest expected.
  console.log(
    `Total on ${model}: expected ${usd(totalExpected)}; ${usd(totalWorst)} if the cache never worked and nothing stopped it.\n` +
      `Ledger so far: ${usd(ledger.totalUsd)} of the ${usd(LEDGER_LIMIT)} limit (budget ${usd(BUDGET)}).`,
  );
  if (process.argv.includes("--estimate")) return;

  const approvedOverLimit = process.argv.includes("--approved-over-limit");
  for (const plan of plans) {
    if (plan.kind === "full" && ledger.runs.some((r) => r.kind === "full" && r.part === plan.part) && !process.argv.includes("--all-again")) {
      throw new Error(`A full ${plan.part} run is already in the ledger. Rerun with --failed or --only; another full run needs the owner's yes (--all-again).`);
    }
  }
  if (totalExpected > RUN_LIMIT) {
    throw new Error(`This run is expected to cost ${usd(totalExpected)}, over the ${usd(RUN_LIMIT)} per-run limit. Not started.`);
  }
  if (!approvedOverLimit && ledger.totalUsd + totalExpected > LEDGER_LIMIT) {
    throw new Error(`This run could take the total to ${usd(ledger.totalUsd + totalExpected)}, over ${usd(LEDGER_LIMIT)}. Ask the owner first.`);
  }

  for (const plan of plans) {
    const { part, prompts } = plan;
    console.log(`\nPart ${part === "choice" ? "1, choice-only" : "2, live connector"}:`);
    const runUsage = zero();
    const results: Record<string, Result> = { ...previous[part] };
    let errorsInARow = 0;
    let done = 0;
    for (const p of prompts) {
      if (!approvedOverLimit && ledger.totalUsd + cost(model, runUsage) >= LEDGER_LIMIT) {
        console.log(`Stopped before ${p.id}: the total reached ${usd(LEDGER_LIMIT)}.`);
        break;
      }
      if (done === 2 && runUsage.cacheRead === 0) {
        console.log(`Stopped before ${p.id}: no cache hits after two prompts, so this part would cost the worst case.`);
        break;
      }
      const at = new Date().toISOString();
      try {
        const response =
          part === "choice"
            ? await client.beta.messages.create({
                model,
                max_tokens: MAX_TOKENS,
                betas: ["server-side-fallback-2026-07-01"],
                fallbacks: "default",
                tools: allTools,
                system: systemChoice,
                messages: messagesFor(p),
              })
            : await client.beta.messages.create({
                model,
                max_tokens: MAX_TOKENS,
                betas: ["mcp-client-2025-11-20", "server-side-fallback-2026-07-01"],
                fallbacks: "default",
                mcp_servers: mcpServers,
                tools: mcpToolset,
                system: SYSTEM_LIVE,
                messages: messagesFor(p),
              });
        const u: Usage = {
          input: response.usage.input_tokens,
          output: response.usage.output_tokens,
          cacheWrite: response.usage.cache_creation_input_tokens ?? 0,
          cacheRead: response.usage.cache_read_input_tokens ?? 0,
        };
        for (const k of Object.keys(u) as (keyof Usage)[]) runUsage[k] += u[k];
        // Part 1 reads the tool_use blocks the model chose (never executed);
        // part 2 reads the mcp_tool_use blocks the connector ran.
        const calls: ToolCall[] = response.content.flatMap((b) =>
          (part === "choice" ? b.type === "tool_use" : b.type === "mcp_tool_use")
            ? [{ name: (b as { name: string }).name, input: ((b as { input?: unknown }).input ?? {}) as Record<string, unknown> }]
            : [],
        );
        const answer = response.content
          .filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === "text")
          .map((b) => b.text)
          .join(" ")
          .slice(0, 300);
        const score: Score =
          response.stop_reason === "refusal"
            ? { id: p.id, verdict: "missed", called: null, detail: "the model declined (refusal)" }
            : scorePrompt(p, calls);
        const c = cost(model, u);
        results[p.id] = { ...score, model, at, calls, answer, costUsd: Number(c.toFixed(5)) };
        errorsInARow = 0;
        done += 1;
        console.log(
          `${p.id} ${score.verdict === "pass" ? "pass" : "FAIL"} ${score.called ?? "(no tool)"}: ${score.detail} ` +
            `[in ${u.input}, out ${u.output}, cache write ${u.cacheWrite}, cache read ${u.cacheRead}; ${usd(c)}]`,
        );
      } catch (error: unknown) {
        // A failed request is not billed; record it and stop after two in a
        // row (usually the server or the token), so a broken run costs nothing more.
        const message = error instanceof Error ? error.message.slice(0, 200) : String(error);
        console.log(`${p.id} ERROR: ${message}`);
        errorsInARow += 1;
        if (errorsInARow >= 2) {
          console.log("Two errors in a row; stopping this part. Check the server, and run npm run evals:token again if the token expired.");
          break;
        }
      }
    }
    const runCost = cost(model, runUsage);
    ledger.runs.push({ at: new Date().toISOString(), model, part, kind: plan.kind, prompts: prompts.map((p) => p.id), usage: runUsage, costUsd: Number(runCost.toFixed(5)) });
    ledger.totalUsd = Number(ledger.runs.reduce((sum, r) => sum + r.costUsd, 0).toFixed(5));
    writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + "\n");
    writeFileSync(resultsPath[part], JSON.stringify(results, null, 2) + "\n");
    previous[part] = results;
    console.log(
      `Part ${part}: input ${runUsage.input}, output ${runUsage.output}, cache write ${runUsage.cacheWrite}, ` +
        `cache read ${runUsage.cacheRead}; cost ${usd(runCost)}. Ledger total ${usd(ledger.totalUsd)} of ${usd(BUDGET)}.`,
    );
  }

  // One results page for both parts.
  const section = (part: Part, title: string, about: string): string[] => {
    const results = previous[part];
    const scores = new Map(Object.values(results).map((r) => [r.id, r as Score]));
    const ran = eligible[part].filter((p) => results[p.id]);
    const passed = ran.filter((p) => results[p.id]!.verdict === "pass").length;
    return [
      `## ${title}`,
      "",
      about,
      "",
      ran.length ? `**${passed} of ${ran.length} passed.** Models: ${[...new Set(ran.map((p) => results[p.id]!.model))].join(", ")}.` : "Not run yet.",
      "",
      resultsTable(eligible[part], scores),
      "",
    ];
  };
  const doc = [
    "# Step 18 evals: automated runs (Claude API)",
    "",
    `Staging server: ${origin}/mcp, read-only test-user token. Latest result per prompt. Widgets are checked by hand (manual-run.md).`,
    "",
    ...section("choice", "Part 1: choice-only (all 30 prompts, all tools, nothing runs)", `All ${allTools.length} tool definitions from tools/list, write tools included, sent as ordinary tools; the model's first tool call and arguments are scored and never executed.`),
    ...section("live", "Part 2: live, through the MCP connector (read-only prompts)", `The staging server attached with the MCP connector; only the ${readOnly.length} read-only tools enabled, so the write prompts (E25 to E30) aren't run here.`),
    ...(existsSync(join(evalsDir, "changes.md")) ? [readFileSync(join(evalsDir, "changes.md"), "utf8").trim(), ""] : []),
    "## Cost",
    "",
    "| Run | Part | Model | Prompts | Input | Output | Cache write | Cache read | Cost |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...ledger.runs.map(
      (r) =>
        `| ${r.at.slice(0, 16).replace("T", " ")} UTC (${r.kind}) | ${r.part} | ${r.model} | ${r.prompts.length} | ${r.usage.input} | ${r.usage.output} | ${r.usage.cacheWrite} | ${r.usage.cacheRead} | ${usd(r.costUsd)} |`,
    ),
    `| **Total** | | | | | | | | **${usd(ledger.totalUsd)}** of ${usd(BUDGET)} |`,
    "",
  ].join("\n");
  writeFileSync(join(evalsDir, "results.md"), doc);
  console.log("\nWrote evals/results.md, evals/choice-results.json, evals/connector-results.json and evals/cost-ledger.json.");
  const firstFull = plans.filter((p) => p.kind === "full");
  const fullCost = ledger.runs.slice(-plans.length).reduce((s, r) => s + (r.kind === "full" ? r.costUsd : 0), 0);
  if (firstFull.length && fullCost > 2) {
    console.log("The full run cost more than $2: ask the owner whether later reruns should use --model claude-sonnet-5-5.");
  }

  // Step 18: the release gate. With --gate, the run fails (exit code 1) when
  // part 2's pass count on this run is below evals/gate.json's minimum, so CI
  // blocks the production release. Only this run's prompts count, so an old
  // pass can't hide a new failure.
  if (process.argv.includes("--gate")) {
    const gate = readJson<{ minPassed: number; of: number }>(join(evalsDir, "gate.json"), { minPassed: Number.POSITIVE_INFINITY, of: 0 });
    const ranNow = plans.find((p) => p.part === "live")?.prompts ?? [];
    const passedNow = ranNow.filter((p) => previous.live[p.id]?.verdict === "pass").length;
    const ok = ranNow.length === gate.of && passedNow >= gate.minPassed;
    console.log(`Release gate: part 2 passed ${passedNow} of ${ranNow.length}; the gate needs at least ${gate.minPassed} of ${gate.of}. ${ok ? "PASS" : "FAIL"}`);
    if (!ok) process.exitCode = 1;
  }
}
