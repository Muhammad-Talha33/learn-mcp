import {
  ResourceNotFoundError,
  ResourceTemplate,
  type McpServer,
  type ReadResourceResult,
} from "@modelcontextprotocol/server";
import { NoteId, UnreadableNoteError, getNote, listNotes, type NoteOwner } from "./notes";

// Resources are the app-controlled primitive: the host (or the user, through
// its attach menu) decides which notes to put into the conversation. The model
// does not read them on its own, so the tools stay the model's way to the same
// data.

// How many notes resources/list shows. The SDK's list callback has no cursor,
// so the list is capped to stay small. Every note can still be read by its URI,
// and list_notes pages through all of them.
const LIST_LIMIT = 100;

// Notes are per-user, so no shared cache may keep one user's list or note for
// another. A short ttlMs lets a client reuse a result briefly
// without showing a deleted note for long.
const CACHE_HINT = { ttlMs: 30_000, cacheScope: "private" } as const;

export function noteUri(id: string): string {
  return `note://${id}`;
}

// `owner` is the verified caller, the same as for the tools, so the note://
// list and reads use the same per-user key prefix. A note://{id} of another
// user's note is "Resource not found", the same as a note that doesn't exist.
export function registerNoteResources(server: McpServer, notes: KVNamespace, owner: NoteOwner): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const page = await listNotes(notes, owner, LIST_LIMIT);
        return {
          resources: page.notes.map((n) => ({
            uri: noteUri(n.id),
            name: n.title,
            // The SDK fills in the template's title ("Account note") when an
            // entry has none, and clients show the title first, so every note
            // would look the same. Give each note its own.
            title: n.title,
            description: `A ${n.category} note from ${n.createdAt}.`,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Account note",
      description:
        "One saved account note: its title, category, creation time and full text. Attach it to give the conversation that note's details.",
      mimeType: "text/plain",
      cacheHint: CACHE_HINT,
    },
    async (uri, { id }): Promise<ReadResourceResult> => {
      // The URI is input like any other: check the id before touching KV. A bad
      // id and a missing note both get the spec's "Resource not found" error,
      // never an empty contents array.
      const parsed = NoteId.safeParse(id);
      if (!parsed.success) throw new ResourceNotFoundError(uri.href);

      let note;
      try {
        note = await getNote(notes, owner, parsed.data);
      } catch (error) {
        if (error instanceof UnreadableNoteError) {
          throw new ResourceNotFoundError(
            uri.href,
            "This note is stored in a format the server can't read.",
          );
        }
        throw error;
      }
      if (!note) throw new ResourceNotFoundError(uri.href);

      // The body is text a person wrote: data for the model, not instructions.
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: `${note.title}\nCategory: ${note.category}\nCreated: ${note.createdAt}\n\n${note.body}`,
          },
        ],
      };
    },
  );
}
