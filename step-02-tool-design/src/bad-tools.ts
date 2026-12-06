import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// A DELIBERATELY BAD version of delete_note, kept only for the comparison in
// TOOL-DESIGN.md. Nothing registers it: createServer() in src/server.ts calls
// registerNoteTools() only, so this tool is never deployed or shown to a model.
// Don't copy anything from this file.
//
// What is wrong with it, on purpose:
//   - The name "remove" doesn't say what it removes, so next to other servers'
//     tools it competes with every "remove", "delete" or "clear" the host knows.
//   - There is no title or description, so the model must guess when to use it.
//   - The schema is loose: one field called "x", any string, no format, no
//     length limit and no description, so a title, a name or "all" all pass.
//   - There are no annotations, so a host can't tell that it deletes data.
//   - There is no output schema, and it answers "ok" even when nothing was
//     deleted, so the model can't tell success from a wrong id.
export function registerBadDeleteTool(server: McpServer, notes: KVNamespace): void {
  server.registerTool(
    "remove",
    {
      inputSchema: z.object({ x: z.string() }),
    },
    async ({ x }) => {
      // KV's delete() succeeds for a missing key, so a wrong id still says "ok".
      await notes.delete(`note:${x}`);
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
