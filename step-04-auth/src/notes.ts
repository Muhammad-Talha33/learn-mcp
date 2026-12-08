import { z } from "zod";

// The note shapes and the Workers KV code live here, apart from the tool
// definitions, so step 4 can scope every key to a user in one place.

// The `error` messages below are what the model reads when its input breaks a
// rule. The SDK puts the tool and field in front ("Invalid arguments for tool
// get_note: id: ..."), so each message says what is wrong and how to fix it.

// The kinds of notes a sales rep writes about a customer account. An enum
// stops the model inventing categories like "phone call" or "Call".
export const NoteCategory = z
  .enum(["call", "meeting", "follow_up", "general"], {
    error: "must be one of 'call', 'meeting', 'follow_up' or 'general'. Pick the closest, or 'general'.",
  })
  .describe(
    "The kind of note: 'call' (phone call), 'meeting' (in person or video), 'follow_up' (something to do later) or 'general' (anything else).",
  );

export const NoteId = z
  .uuid({
    error:
      "must be a note id, a UUID such as '3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c', not a title or a name. Call list_notes to find the id.",
  })
  .describe(
    "The note's id, a UUID such as '3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c'. Get it from list_notes or create_note.",
  );

export const NoteTitle = z
  .string({ error: "must be text." })
  .trim()
  .min(1, { error: "must not be empty. Give the note a short title." })
  .max(120, { error: "must be 120 characters or fewer. Shorten it and put the detail in body." })
  .describe("A short title, for example 'Call with Ali at Karachi Foods'.");

export const NoteBody = z
  .string({ error: "must be text." })
  .trim()
  .min(1, { error: "must not be empty. Put what the note is about here." })
  .max(4000, {
    error: "must be 4,000 characters or fewer. Shorten it, or split it into more than one note.",
  })
  .describe(
    "The full text of the note, for example 'Wants the new price list by Friday.'",
  );

// Thrown by the store for the two failures that have their own fix. The tools
// turn them into messages; anything else is an unexpected storage failure.
export class UnreadableNoteError extends Error {
  constructor(readonly id: string) {
    super(`Stored note ${id} does not match the Note schema.`);
  }
}

export class InvalidCursorError extends Error {
  constructor() {
    super("KV rejected the list cursor.");
  }
}

export const Note = z.object({
  id: NoteId,
  title: NoteTitle,
  body: NoteBody,
  category: NoteCategory,
  createdAt: z.iso.datetime().describe("When the note was created (ISO 8601, UTC)."),
});
export type Note = z.infer<typeof Note>;

// What list_notes returns for each note: no body, to keep the list small.
export const NoteSummary = Note.omit({ body: true });
export type NoteSummary = z.infer<typeof NoteSummary>;

// The summary minus the id is stored as KV metadata (at most 1 KB), so listing
// reads only the key list and never fetches every note.
type NoteMetadata = Omit<NoteSummary, "id">;

// Whose notes. Every store function takes this, built from the verified
// identity (see src/identity.ts), never from tool input.
export interface NoteOwner {
  orgId: string;
  userId: string;
}

// The one place a note's KV key is built, for the tools, the note:// resources
// and anything added later:
//   org:<orgId>:user:<userId>:note:<noteId>
// Listing asks KV for exactly this prefix, so one user's list can never
// include another user's notes, in their company or any other.
export function notePrefix({ orgId, userId }: NoteOwner): string {
  // An id with ":" in it could make one owner's prefix look like another's.
  // Better Auth's ids never contain one; refuse it rather than trust that.
  if (!orgId || !userId || orgId.includes(":") || userId.includes(":")) {
    throw new Error("Refusing to build a note key from an unsafe company or user id");
  }
  return `org:${orgId}:user:${userId}:note:`;
}
const keyFor = (owner: NoteOwner, id: string) => `${notePrefix(owner)}${id}`;

export async function createNote(
  kv: KVNamespace,
  owner: NoteOwner,
  input: Pick<Note, "title" | "body" | "category">,
): Promise<Note> {
  const note: Note = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    ...input,
  };
  const metadata: NoteMetadata = {
    title: note.title,
    category: note.category,
    createdAt: note.createdAt,
  };
  await kv.put(keyFor(owner, note.id), JSON.stringify(note), { metadata });
  return note;
}

// Returns null when there is no such note, so the tool can explain what to do.
// A note that exists but can't be read is a different problem with a different
// fix, so it throws UnreadableNoteError instead of pretending it isn't there.
export async function getNote(kv: KVNamespace, owner: NoteOwner, id: string): Promise<Note | null> {
  const stored = await kv.get(keyFor(owner, id));
  if (stored === null) return null;

  // Parse what we read back: the stored shape could change between steps.
  let json: unknown;
  try {
    json = JSON.parse(stored);
  } catch {
    throw new UnreadableNoteError(id);
  }
  const parsed = Note.safeParse(json);
  if (!parsed.success) throw new UnreadableNoteError(id);
  return parsed.data;
}

export async function listNotes(
  kv: KVNamespace,
  owner: NoteOwner,
  limit: number,
  cursor?: string,
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const prefix = notePrefix(owner);
  let page: KVNamespaceListResult<NoteMetadata>;
  try {
    page = await kv.list<NoteMetadata>({ prefix, limit, cursor });
  } catch (error) {
    // With a cursor, the likeliest cause is a cursor KV no longer accepts.
    if (cursor) throw new InvalidCursorError();
    throw error;
  }

  const notes: NoteSummary[] = [];
  for (const key of page.keys) {
    // Skip any key without metadata rather than failing the whole list.
    if (!key.metadata) continue;
    notes.push({ id: key.name.slice(prefix.length), ...key.metadata });
  }

  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}

// Returns false when there was nothing to delete.
export async function deleteNote(kv: KVNamespace, owner: NoteOwner, id: string): Promise<boolean> {
  // KV's delete() succeeds even for a missing key, so check first to report it.
  const key = keyFor(owner, id);
  const exists = (await kv.get(key)) !== null;
  if (!exists) return false;
  await kv.delete(key);
  return true;
}
