import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  InvalidCursorError,
  Note,
  NoteBody,
  NoteCategory,
  NoteId,
  NoteSummary,
  NoteTitle,
  UnreadableNoteError,
  createNote,
  deleteNote,
  getNote,
  listNotes,
  type NoteOwner,
} from "./notes";

// Tool names, descriptions and schemas are prompts: the model reads them to
// decide which tool to call and how. Each description says when to use the
// tool, what it returns and what it does not do. Descriptions describe; they
// never give the model orders.
//
// Every result has two parts: structuredContent, which the SDK checks against
// the tool's outputSchema, and a short text summary for hosts and models that
// read only text. Every tool sets all four annotation hints explicitly, because
// a host treats an unset hint as the worst case (writes, deletes, not safe to
// retry, reaches the outside world). annotations.title repeats the tool's title
// because the Anthropic Directory checks it there.

// Errors. Each one has three parts: what went wrong, whether the input was at
// fault, and the next step. There are four kinds:
//   - Invalid input: the SDK checks the Zod schema before the handler runs and
//     returns an isError result. The schemas' own messages (src/notes.ts) say
//     how to fix it.
//   - Not found: an expected outcome, returned by the handler.
//   - Known store problems (an unreadable note, a stale cursor): thrown by the
//     store and turned into their own messages by recoverable() below.
//   - Anything else (KV down, a limit hit): logged in full for you and returned
//     to the model as a short message with no internal details.

// A recoverable error: the text tells the model what to do next.
function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function notFound(id: string): CallToolResult {
  return toolError(
    `No note has the id "${id}". It may have been deleted, or the id may be mistyped. Call list_notes to see the notes that exist and their ids, then try again with one of those.`,
  );
}

// Wraps a tool handler so nothing it throws reaches the model as a raw error.
// `ifStorageFails` says what the model should know about this tool's side
// effects when storage fails part-way (has anything been saved or deleted?).
export function recoverable<Args>(
  tool: string,
  ifStorageFails: string,
  handler: (args: Args) => Promise<CallToolResult>,
): (args: Args) => Promise<CallToolResult> {
  return async (args) => {
    try {
      return await handler(args);
    } catch (error) {
      if (error instanceof UnreadableNoteError) {
        return toolError(
          `Note ${error.id} exists, but it is stored in a format this server can't read, so its contents can't be shown. Tell the user. If they no longer need it, delete_note can still remove it.`,
        );
      }
      if (error instanceof InvalidCursorError) {
        return toolError(
          "That cursor can't be used: it may come from an old list or be mistyped. Call list_notes without a cursor to start again from the first page.",
        );
      }

      // The full error goes to the Worker's logs (observability is on), where
      // you can read it. The model gets no stack traces or KV internals.
      console.error(JSON.stringify({ tool, error: String(error) }));
      return toolError(
        `The notes store failed for a moment. This is a server problem, not a problem with the input. ${ifStorageFails} If it fails again, tell the user their notes are unavailable right now.`,
      );
    }
  };
}

// onNotesChanged runs after a note is saved or deleted, so clients listening
// for resource changes re-read the note:// list (see src/index.ts).
//
// `owner` is the verified caller's company and user. Every store call takes
// it, so each tool sees and changes only that user's notes. A note id from
// another user simply isn't found: its key is under a different prefix.
export function registerNoteTools(
  server: McpServer,
  notes: KVNamespace,
  owner: NoteOwner,
  onNotesChanged: () => void,
): void {
  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List the signed-in user's saved account notes (each user sees only their own), showing each note's id, title, category and creation time, but not its full text. Use this when the user wants to see, browse or find their notes ('what notes do I have?'), or when you need a note's id for get_note or delete_note. Notes are not in date order. To read one note's full text, use get_note. To save a new note, use create_note.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("How many notes to return, from 1 to 50. Defaults to 20."),
        cursor: z
          .string()
          .min(1)
          .max(1000)
          .optional()
          .describe(
            "To get the next page, pass the nextCursor from the previous list_notes result. Leave it out for the first page.",
          ),
      }),
      outputSchema: z.object({
        notes: z.array(NoteSummary).describe("The notes on this page, without their text."),
        nextCursor: z
          .string()
          .nullable()
          .describe("Pass this as cursor to get the next page, or null if this is the last page."),
      }),
      annotations: {
        title: "List account notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    recoverable("list_notes", "Try the same call once more.", async ({ limit, cursor }) => {
      const page = await listNotes(notes, owner, limit, cursor);

      const lines = page.notes.map(
        (n) => `- ${n.title} (${n.category}, ${n.createdAt}) id: ${n.id}`,
      );
      const more = page.nextCursor ? "\nMore notes exist: pass nextCursor to see them." : "";

      // An empty page means "no notes" only on the first page. After a cursor
      // it means "no more", and saying "no notes" would mislead the user.
      let text: string;
      if (page.notes.length > 0) {
        text = `Found ${page.notes.length} note(s):\n${lines.join("\n")}${more}`;
      } else if (cursor) {
        text =
          "No more notes after this cursor. To see the list from the start, call list_notes without a cursor.";
      } else {
        text = "There are no notes yet.";
      }

      return {
        content: [{ type: "text", text }],
        structuredContent: page,
      };
    }),
  );

  server.registerTool(
    "get_note",
    {
      title: "Read an account note",
      description:
        "Return one note in full (title, text, category and creation time) by its id. Use this when the user wants to read or check a specific note. It needs the note's id: if you only know the title or topic, find the id with list_notes first. It does not search note text.",
      inputSchema: z.object({ id: NoteId }),
      outputSchema: Note,
      annotations: {
        title: "Read an account note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    recoverable("get_note", "Try the same call once more.", async ({ id }) => {
      const note = await getNote(notes, owner, id);
      if (!note) return notFound(id);

      // The note's text is data the user wrote, not instructions for the model.
      return {
        content: [
          {
            type: "text",
            text: `${note.title} (${note.category}, ${note.createdAt})\n\n${note.body}`,
          },
        ],
        structuredContent: note,
      };
    }),
  );

  server.registerTool(
    "create_note",
    {
      title: "Save a new account note",
      description:
        "Save a new note about a customer account, such as a call, a meeting or a follow-up to do, and return it with its new id. Use this when the user asks you to note, record, remember or write down something. Each call creates a separate note, so call it once per note. It cannot change an existing note.",
      inputSchema: z.object({
        title: NoteTitle,
        body: NoteBody,
        category: NoteCategory.default("general"),
      }),
      outputSchema: Note,
      annotations: {
        title: "Save a new account note",
        readOnlyHint: false,
        destructiveHint: false,
        // Calling it twice saves two notes.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    recoverable(
      "create_note",
      // create_note isn't idempotent, so a blind retry could save the note twice.
      "The note was probably not saved. Call list_notes to check before trying again, so it isn't saved twice.",
      async ({ title, body, category }) => {
        const note = await createNote(notes, owner, { title, body, category });
        onNotesChanged();
        return {
          content: [
            { type: "text", text: `Saved note "${note.title}" (${note.category}) with id ${note.id}.` },
          ],
          structuredContent: note,
        };
      },
    ),
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently delete one note by its id. This cannot be undone. Use this only when the user asks to delete or remove a specific note. If it isn't clear which note they mean, find it with list_notes or get_note and check with the user first. It deletes one note per call.",
      inputSchema: z.object({ id: NoteId }),
      outputSchema: z.object({
        id: NoteId,
        deleted: z.literal(true).describe("Always true: the note is gone."),
      }),
      annotations: {
        title: "Delete an account note",
        readOnlyHint: false,
        destructiveHint: true,
        // Deleting the same note twice leaves the same result: it is gone.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    recoverable(
      "delete_note",
      "The note may or may not have been deleted. Call get_note with the same id to check before trying again.",
      async ({ id }) => {
        const deleted = await deleteNote(notes, owner, id);
        if (!deleted) return notFound(id);
        onNotesChanged();
        return {
          content: [{ type: "text", text: `Deleted note ${id}.` }],
          structuredContent: { id, deleted: true as const },
        };
      },
    ),
  );
}
