import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { QUESTIONS, QUESTION_NAMES, paramsFor } from "./business-questions";
import { COMPARISON_NAMES, compareDesigns } from "./compare-designs";
import { DatabaseUnavailableError, readOnly } from "./db";
import { describeSchema } from "./describe-schema";
import type { Identity } from "./identity";

// The three sales tools. All of them:
//   - only read: each runs inside a READ ONLY transaction (src/db.ts), and all
//     four annotation hints say so;
//   - run fixed SQL written in this project. No tool takes SQL, a table name
//     or a column name as input, so the model can't run its own queries;
//   - are scoped to the caller's company, which comes from the verified token
//     (identity.orgId). No tool takes a company or user id as input.
// Tool names, descriptions and schemas are prompts: they tell the model when
// to use each tool and what it gets back.

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

// Wraps a handler so a database failure reaches the model as a short,
// recoverable message, and the details (never the connection string) go to
// the Worker's logs.
function recoverable<Args>(tool: string, handler: (args: Args) => Promise<CallToolResult>) {
  return async (args: Args): Promise<CallToolResult> => {
    try {
      return await handler(args);
    } catch (error) {
      console.error(JSON.stringify({ tool, error: String(error), unavailable: error instanceof DatabaseUnavailableError }));
      return toolError(
        "The sales database didn't answer just now. This is a server problem, not a problem with the input. Try once more; if it fails again, tell the user their sales data is unavailable right now.",
      );
    }
  };
}

const Cell = z.union([z.string(), z.number(), z.null()]);
const Rows = z.array(z.record(z.string(), Cell));

/** Turns rows into short text lines for hosts that read only text. */
function asText(rows: Record<string, unknown>[]): string {
  return rows.map((row) => `- ${Object.entries(row).map(([k, v]) => `${k}: ${String(v)}`).join(", ")}`).join("\n");
}

/** pg hands back numbers, strings and nulls for our queries; anything else becomes text. */
function cells(rows: Record<string, unknown>[]): Record<string, z.infer<typeof Cell>>[] {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([k, v]) => [k, typeof v === "number" || typeof v === "string" || v === null ? v : String(v)]),
    ),
  );
}

export function registerSalesTools(server: McpServer, databaseUrl: string | undefined, identity: Identity): void {
  const org = identity.orgId;

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe how the signed-in company's sales database is designed: each table's purpose, columns, primary key, foreign keys (which table each one points to), unique and check constraints, and how many rows the company has in each. Use it when the user asks what data exists, how the tables relate, or why the database is designed this way (normal forms, keys, the price kept on each order line). It returns the design only, not sales figures; use answer_business_question for those. Takes no input and changes nothing.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            name: z.string().describe("Table name; staging.* tables hold imported data, not the live design."),
            purpose: z.string().describe("What one row of the table is."),
            columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
            primaryKey: z.array(z.string()).describe("The columns that identify one row; org_id is part of every key."),
            foreignKeys: z.array(
              z.object({ columns: z.array(z.string()), references: z.string(), referencedColumns: z.array(z.string()) }),
            ),
            unique: z.array(z.array(z.string())).describe("Column sets that must be unique."),
            checks: z.array(z.string()).describe("CHECK constraints, as SQL."),
            rowsInYourCompany: z.number().describe("Rows the signed-in company has in this table."),
          }),
        ),
      }),
      annotations: { title: "Describe the sales database", ...READ_ONLY },
    },
    recoverable("describe_schema", async () => {
      const tables = await readOnly(databaseUrl, (query) => describeSchema(query, org));
      const text = tables
        .map((t) => {
          const links = t.foreignKeys.map((f) => `(${f.columns.join(", ")}) → ${f.references}`).join("; ");
          return `${t.name} (${t.rowsInYourCompany} rows): ${t.purpose}\n  columns: ${t.columns.map((c) => c.name).join(", ")}\n  primary key: (${t.primaryKey.join(", ")})${links ? `\n  links: ${links}` : ""}`;
        })
        .join("\n");
      return { content: [{ type: "text", text }], structuredContent: { tables } };
    }),
  );

  const questionList = QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].title.toLowerCase()})`).join("; ");

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        `Answer one of ten fixed questions about the signed-in company's sales, from its database. The questions: ${questionList}. ` +
        "Use it for questions such as 'who bought the most last month?' (top_customers) or 'how did sales go this year?' (monthly_revenue). Pick the question that fits, and pass from and to (inclusive, YYYY-MM-DD) to limit it to a period; leave them out for all time. The server doesn't know today's date, so work out dates like 'last month' yourself. Money is in PKR; revenue is quantity times the price each sale was made at, before tax. If no question fits, say so rather than stretching one. Changes nothing.",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which question to answer."),
        from: z.iso.date().optional().describe("First day of the period, YYYY-MM-DD, inclusive. Leave out for no start."),
        to: z.iso.date().optional().describe("Last day of the period, YYYY-MM-DD, inclusive. Leave out for no end."),
        limit: z.number().int().min(1).max(50).default(12).describe("Most rows to return, from 1 to 50. Defaults to 12."),
      }),
      outputSchema: z.object({
        question: z.enum(QUESTION_NAMES),
        title: z.string().describe("What the rows show."),
        period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
        currency: z.literal("PKR"),
        columns: z.array(z.string()),
        rows: Rows,
      }),
      annotations: { title: "Answer a sales question", ...READ_ONLY },
    },
    recoverable("answer_business_question", async ({ question, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`The period starts (${from}) after it ends (${to}). Swap the dates or fix one of them, then try again.`);
      }
      const { title, sql } = QUESTIONS[question];
      const params = paramsFor(question, { org, from: from ?? null, to: to ?? null, limit });
      const rows = cells(await readOnly(databaseUrl, (query) => query(sql, params)));
      const period = { from: from ?? null, to: to ?? null };
      const columns = rows[0] ? Object.keys(rows[0]) : [];
      const when = from || to ? ` (${from ?? "start"} to ${to ?? "latest"})` : " (all time)";
      const text = rows.length
        ? `${title}${when}, PKR:\n${asText(rows)}`
        : `${title}${when}: no matching sales. The company may have no data for this period.`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { question, title, period, currency: "PKR" as const, columns, rows },
      };
    }),
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat and normalized designs",
      description:
        "Ask one question of both the original flat sales spreadsheet and the normalized tables, and show where they disagree and which anomaly causes it. Comparisons: customer_cities (customers the spreadsheet puts in more than one city: the update anomaly), total_revenue (rows with several products in one cell that SQL can't sum: a 1NF violation), product_prices (several prices per product, and why each sale keeps its own price), product_list (products the spreadsheet can't hold or would lose: insert and delete anomalies). Use it when the user asks why the old spreadsheet gave odd answers or why the database is normalized. For actual sales figures use answer_business_question. Changes nothing.",
      inputSchema: z.object({
        comparison: z.enum(COMPARISON_NAMES).describe("Which comparison to run."),
      }),
      outputSchema: z.object({
        comparison: z.enum(COMPARISON_NAMES),
        question: z.string(),
        flat: Rows.describe("What the flat spreadsheet gives."),
        normalized: Rows.describe("What the normalized tables give."),
        differences: z.array(z.string()).describe("Where the two disagree, in plain words."),
        anomaly: z.string().describe("Which design problem causes the difference, and how normalization fixes it."),
      }),
      annotations: { title: "Compare the flat and normalized designs", ...READ_ONLY },
    },
    recoverable("compare_designs", async ({ comparison }) => {
      const result = await readOnly(databaseUrl, (query) => compareDesigns(query, org, comparison));
      const structured = { ...result, flat: cells(result.flat), normalized: cells(result.normalized) };
      const text = [
        result.question,
        result.differences.length ? result.differences.map((d) => `- ${d}`).join("\n") : "- The two designs agree for this company's data.",
        result.anomaly,
      ].join("\n");
      return { content: [{ type: "text", text }], structuredContent: structured };
    }),
  );
}
