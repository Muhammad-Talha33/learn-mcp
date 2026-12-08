import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "./identity";

// Tools about the caller and their company. whoami is for anyone; the company
// member list is for admins only.

const Member = z.object({
  name: z.string().describe("The member's name."),
  email: z.string().describe("The member's email address."),
  role: z.enum(["admin", "member"]).describe("Their role in the company."),
  joinedAt: z.string().describe("When they joined the company (ISO 8601, UTC)."),
});

export function registerAccountTools(server: McpServer, authDb: D1Database, identity: Identity): void {
  server.registerTool(
    "whoami",
    {
      title: "Show who is signed in",
      description:
        "Show which Stockroom user and company this connection is signed in as, and the user's role in that company (admin or member). Use this when the user asks who they are signed in as, which company they're working in, or whether they are an admin. It takes no input and changes nothing.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        userId: z.string().describe("The signed-in user's id."),
        orgId: z.string().describe("The id of the company chosen when this connection was made."),
        role: z.enum(["admin", "member"]).describe("The user's current role in that company."),
      }),
      annotations: {
        title: "Show who is signed in",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const { userId, orgId, role } = identity;
      return {
        content: [{ type: "text", text: `Signed in as user ${userId} in company ${orgId}, with the ${role} role.` }],
        structuredContent: { userId, orgId, role },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the signed-in user's company, with each person's name, email, role (admin or member) and join date. Only company admins can use this; for anyone else it returns a 'Forbidden (403)' error and lists nothing. Use it when an admin asks who is in their company or who the admins are. It shows the caller's own company only, and changes nothing.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(50)
          .describe("How many members to return, from 1 to 100. Defaults to 50."),
        offset: z
          .number()
          .int()
          .min(0)
          .max(100_000)
          .default(0)
          .describe("How many members to skip, for the next page: pass the nextOffset from the previous result. Leave it out for the first page."),
      }),
      outputSchema: z.object({
        members: z.array(Member).describe("The members on this page, oldest first."),
        nextOffset: z.number().nullable().describe("Pass this as offset for the next page, or null if this is the last page."),
      }),
      annotations: {
        title: "List company members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, offset }): Promise<CallToolResult> => {
      // The role was read from the database on this request (src/identity.ts),
      // so a demoted admin is refused straight away.
      if (identity.role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Forbidden (403): list_company_members is only for company admins, and your role in this company is "${identity.role}". This is not something a retry will fix. Tell the user that a company admin can list the members, or can make them an admin.`,
            },
          ],
        };
      }

      try {
        // Ask for one extra row to know whether there is another page. The
        // company comes from the verified identity, never from the input.
        const { results } = await authDb
          .prepare(
            `SELECT u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS joinedAt
             FROM "member" m JOIN "user" u ON u."id" = m."userId"
             WHERE m."organizationId" = ?1
             ORDER BY m."createdAt", m."id"
             LIMIT ?2 OFFSET ?3`,
          )
          .bind(identity.orgId, limit + 1, offset)
          .all<{ name: string; email: string; role: string; joinedAt: string | number }>();

        const page = results.slice(0, limit);
        const members = page.map((row) => ({
          name: row.name,
          email: row.email,
          // Only admin and member exist; anything else is shown as member.
          role: row.role === "admin" ? ("admin" as const) : ("member" as const),
          joinedAt: new Date(row.joinedAt).toISOString(),
        }));
        const nextOffset = results.length > limit ? offset + limit : null;

        const lines = members.map((m) => `- ${m.name} <${m.email}>, ${m.role}, joined ${m.joinedAt}`);
        const more = nextOffset !== null ? `\nMore members exist: pass offset ${nextOffset} to see them.` : "";
        const text = members.length
          ? `${members.length} member(s):\n${lines.join("\n")}${more}`
          : "No members on this page.";
        return { content: [{ type: "text", text }], structuredContent: { members, nextOffset } };
      } catch (error) {
        console.error(JSON.stringify({ tool: "list_company_members", error: String(error) }));
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "The member list couldn't be read just now. This is a server problem, not a problem with the input. Try once more; if it fails again, tell the user the member list is unavailable right now.",
            },
          ],
        };
      }
    },
  );
}
