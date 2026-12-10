import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { QUESTIONS, QUESTION_NAMES, paramsFor } from "./business-questions";
import { COMPARISON_NAMES, compareDesigns } from "./compare-designs";
import { describeSchema } from "./describe-schema";
import type { Tenant } from "./tenant";
import type { TenantData } from "./tenant-router";
import { READ_ONLY, Rows, asText, cells, recoverable, toolError } from "./tool-helpers";

// The three read-only sales tools from step 5. All of them:
//   - only read: each runs inside a READ ONLY forTenant() transaction
//     (src/db.ts), and all four annotation hints say so;
//   - run fixed SQL written in this project. No tool takes SQL, a table name
//     or a column name as input, so the model can't run its own queries;
//   - are scoped to the caller's company twice: data.run() (the tenant router,
//     then forTenant()) sets it for the database's row-level security, and
//     every query filters on it too. It comes from the verified token
//     (tenant.orgId); no tool takes a company or user id as input, and none
//     knows whether the company is on the shared or its own database.
// Tool names, descriptions and schemas are prompts: they tell the model when
// to use each tool and what it gets back.

export function registerSalesTools(server: McpServer, data: TenantData, tenant: Tenant): void {
  const org = tenant.orgId;

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "For questions about what the sales database holds, not sales figures. List the signed-in company's sales tables: each table's purpose, columns, primary key, foreign keys (which table each one points to), unique and check constraints, and how many rows the company has in each. Use it when the user asks what data exists, which tables and columns there are, or how the tables link to each other. " +
        "For why the data is split into these tables instead of one flat table (normal forms, anomalies, trade-offs), use compare_designs. It returns the structure only, not sales figures; use get_sales_summary or answer_business_question for those. Takes no input and changes nothing.",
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
    recoverable(tenant, "describe_schema", async () => {
      const tables = await data.run((query) => describeSchema(query, org));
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
        "For totals, trends and breakdowns by month, product or customer (how sales went, best sellers, biggest customers), prefer get_sales_summary, which also shows a chart; use this tool for the other questions in the list. Pick the question that fits, and pass from and to (inclusive, YYYY-MM-DD) to limit it to a period; leave them out for all time. The server doesn't know today's date, so work out dates like 'last month' yourself. Money is in PKR; revenue is quantity times the price each sale was made at, before tax. If no question fits, say so rather than stretching one. Changes nothing.",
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
    recoverable(tenant, "answer_business_question", async ({ question, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`The period starts (${from}) after it ends (${to}). Swap the dates or fix one of them, then try again.`);
      }
      const { title, sql } = QUESTIONS[question];
      const params = paramsFor(question, { org, from: from ?? null, to: to ?? null, limit });
      const rows = cells(await data.run((query) => query(sql, params)));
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
        "For questions about why the sales database is designed the way it is, not sales figures: why the data is split into customers, orders and order lines instead of one flat table, the normal forms, and the trade-offs. Ask one question of both the original flat sales spreadsheet and the normalized tables, and show where they disagree and which anomaly causes it. Comparisons: customer_cities (customers the spreadsheet puts in more than one city: the update anomaly), total_revenue (rows with several products in one cell that SQL can't sum: a 1NF violation), product_prices (several prices per product, and why each sale keeps its own price), product_list (products the spreadsheet can't hold or would lose: insert and delete anomalies). Use it when the user asks why the database is designed this way or normalized, or why the old spreadsheet gave odd answers; pick the comparison that fits, or customer_cities if none is named. For what the tables and columns are, use describe_schema. For actual sales figures use get_sales_summary or answer_business_question. Changes nothing.",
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
    recoverable(tenant, "compare_designs", async ({ comparison }) => {
      const result = await data.run((query) => compareDesigns(query, org, comparison));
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
