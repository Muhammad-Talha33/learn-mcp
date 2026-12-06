# Bad versus good tool design: `remove` and `delete_note`

The model never reads our code. It picks a tool, and fills in its arguments, only from what the server advertises in `tools/list`: the name, the description, the input schema and the annotations. So two tools that run the same KV delete can behave very differently in a chat.

- **Bad:** `remove` in [src/bad-tools.ts](src/bad-tools.ts). It is never registered, so it is never deployed.
- **Good:** `delete_note` in [src/tools.ts](src/tools.ts).

## What the model sees

**Bad**

```json
{
  "name": "remove",
  "inputSchema": { "type": "object", "properties": { "x": { "type": "string" } }, "required": ["x"] }
}
```

**Good** (shortened)

```json
{
  "name": "delete_note",
  "title": "Delete an account note",
  "description": "Permanently delete one note by its id. This cannot be undone. Use this only when the user asks to delete or remove a specific note. If it isn't clear which note they mean, find it with list_notes or get_note and check with the user first. ...",
  "inputSchema": { "properties": { "id": { "type": "string", "format": "uuid", "description": "The note's id, a UUID such as '3f2b8c1e-...'. Get it from list_notes or create_note." } } },
  "outputSchema": { "properties": { "id": {}, "deleted": { "const": true } } },
  "annotations": { "title": "Delete an account note", "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false }
}
```

## Side by side

| Design choice | `remove` (bad) | `delete_note` (good) | Why it changes what the model does |
|---|---|---|---|
| **Name** | `remove`: remove what? | `delete_note`: a verb and its object | A host can load tools from many servers. "Remove" competes with every remove, delete and clear tool the host knows about. `delete_note` matches "delete my note about Karachi Foods" and nothing else. |
| **Description** | None | Says what it does, that it can't be undone, when to use it, and what to do when the request is unclear | With no description the model guesses from the name alone. It may skip the tool when it should use it, or use it for things it can't do, such as clearing a list. The good description also sends the model to `list_notes` first when it only knows a title. |
| **Input schema** | `x`: any string | `id`: a UUID with a description that says where to get one | Given `x`, the model will most likely pass the note's title (`"Karachi Foods call"`) or a name. The good schema says what an id looks like and where it comes from, and the SDK refuses a title with a message that says to call `list_notes`. |
| **Annotations** | None | `destructiveHint: true`, `readOnlyHint: false` | Without hints a host can't tell a delete from a read. Claude and ChatGPT use `destructiveHint` to ask the user before the call goes through, so a wrong guess is caught before the note is gone. |
| **Result** | Always `"ok"` | `{ id, deleted: true }` plus a text summary, or a recoverable error | KV's `delete()` succeeds for a key that doesn't exist. So `remove` says "ok" for a mistyped id, and the model tells the user the note is deleted when it isn't. `delete_note` checks first and replies with "No note has the id … Call list_notes …". |

## One request, two outcomes

The user says: *"Delete my note about the Karachi Foods call."*

**With `remove`:**

1. The model has no id and no instruction to look one up. Its likeliest call is `remove({ "x": "Karachi Foods call" })`.
2. The host can't tell the call deletes data, so it may run it without asking the user.
3. KV deletes the key `note:Karachi Foods call`, which never existed, and the tool answers `"ok"`.
4. The model tells the user the note is deleted. The note is still there, and nobody knows.

**With `delete_note`:**

1. The description says the tool needs an id and to find it with `list_notes`, so the model calls `list_notes` first.
2. It finds `Call with Ali at Karachi Foods` and its id. If two notes match, the description tells it to check with the user.
3. It calls `delete_note({ "id": "3f2b…" })`. Because of `destructiveHint`, the host asks the user to confirm.
4. The result `{ id, deleted: true }` confirms what happened. If the model passes a title by mistake, the error says to call `list_notes`, and it recovers on the next turn.

## Why the good version is called correctly more often

Every part of the good design takes one guess away from the model:

- **The name and description** decide *whether* this tool is picked, and for what.
- **The schema** decides *what goes in*.
- **The annotations** let the host catch a wrong call *before* it does any harm.
- **The structured result and errors** tell the model *what actually happened*, and how to recover.

The bad version leaves every one of these to the model. Each guess is a chance to be wrong, and a delete is the worst place to be wrong.

This comparison is reasoned from what each tool advertises; it isn't measured. To see it for yourself, register `remove` on a local copy of the server (never the deployed one), connect the MCP Inspector or a client to it, and try the same request against both tools.
