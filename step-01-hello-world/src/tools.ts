import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Tool names, descriptions and schemas are prompts: the model reads them to
// decide which tool to call and how. Keep them clear and specific.
export function registerTools(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Return a short, friendly greeting for a person by name. Use this when the user asks you to greet or say hello to someone, for example 'say hello to Ayesha'.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The name of the person to greet, for example 'Ayesha'."),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The greeting text."),
      }),
      // Read-only: it changes nothing. Closed world: it calls no outside service.
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time, in a given IANA time zone or in UTC if none is given. Use this when the user asks what time or date it is, for example 'what time is it in Karachi?' (timezone 'Asia/Karachi').",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "An IANA time zone name such as 'Asia/Karachi' or 'America/New_York'. Defaults to 'UTC'.",
          ),
      }),
      outputSchema: z.object({
        timezone: z.string().describe("The IANA time zone used."),
        iso: z.string().describe("The current instant in ISO 8601 (UTC)."),
        formatted: z
          .string()
          .describe("The current date and time, formatted in that time zone."),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();

      let formatted: string;
      try {
        // Intl throws a RangeError for an unknown zone, which doubles as validation.
        formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // A recoverable error the model can act on, instead of an opaque throw.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a valid IANA time zone. Use a name like "Asia/Karachi", "Europe/London" or "UTC", then try again.`,
            },
          ],
        };
      }

      return {
        content: [{ type: "text", text: `It is ${formatted} (${zone}).` }],
        structuredContent: { timezone: zone, iso: now.toISOString(), formatted },
      };
    },
  );
}
