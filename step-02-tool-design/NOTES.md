# Step 02 notes

**Live MCP URL:** https://learn-mcp-step-02.mtalha-dev.workers.dev/mcp

Stockroom's account-notes toolset on a remote MCP server on Cloudflare Workers, with the notes stored in Workers KV (binding `NOTES`). There is no auth yet (step 4 adds it), so anyone with the URL can read and change the notes: use test notes only. It has four tools:

| Tool | What it does | Annotations |
|---|---|---|
| `list_notes` | Lists notes (id, title, category, date, no body), 1 to 50 a page, with `nextCursor` for the next page | read-only, idempotent |
| `get_note` | Returns one note in full by its UUID | read-only, idempotent |
| `create_note` | Saves a note: `title` (1 to 120 characters), `body` (1 to 4,000), `category` (`call`, `meeting`, `follow_up` or `general`, default `general`) | not idempotent |
| `delete_note` | Permanently deletes one note by its UUID | destructive, idempotent |

Every tool has an `outputSchema` and returns `structuredContent` with a short text summary. All four hints are set on every tool, with `openWorldHint: false`.

Tested in claude.ai (`claude.png`) and ChatGPT (`chatgpt.png`), with more screenshots in `claude-*.png` and `chatgpt-*.png`.

## How it is built

- `src/index.ts`: creates `createMcpHandler` once at module level. The factory doesn't receive `env`, so the KV binding comes from `import { env } from "cloudflare:workers"`.
- `src/server.ts`: builds a new `McpServer` for every request and registers the notes tools.
- `src/notes.ts`: the Zod schemas (with error messages that say how to fix the input) and the KV code. Keys are `note:<uuid>`. Each note's title, category and date are also saved as KV metadata, so `list_notes` never reads every note.
- `src/tools.ts`: the four tools with their descriptions, schemas and annotations. `recoverable()` turns every failure into an `isError` result that says what to do next, and logs storage failures without showing their internals to the model.
- `src/bad-tools.ts`: a deliberately bad `remove` tool, for comparison only. It is never registered or deployed.
- `test/notes.test.ts`: 9 tests in the Workers runtime against a local, simulated KV. They cover the tool list and annotations, the create, read, list and delete flow, paging, and the content of every error message.
- [TOOL-DESIGN.md](TOOL-DESIGN.md): why `delete_note` is called correctly more often than `remove`.

## Why KV and not memory

Cloudflare runs many copies of the Worker and can stop any of them at any time, and two calls in one chat can reach different copies. A note held in memory would disappear, or be missing on the next call. KV is shared by every copy. It is eventually consistent (changes can take up to about 60 seconds to reach every region), which is fine for notes.

## Set up, run and test

```powershell
npx wrangler kv namespace create NOTES   # once; put the id in wrangler.jsonc
cd step-02-tool-design
npm install
npm run dev          # http://localhost:8787/mcp, with a local simulated KV
npm test
npm run typecheck
npm run deploy
```

## Reflection

- **What I learned:** The model never sees my code, only each tool's name, description, schema and annotations, so those are the real interface. A precise id schema and a description that says "find the id with list_notes first" do more for correct calls than any code, and `destructiveHint` is what lets Claude and ChatGPT ask before a delete.
- **What was hard, and how I got past it:** Knowing whether my tests in Claude and ChatGPT really tested tool choice. In one long chat the model could answer from what it already remembered, without calling a tool, so I ran each check in a fresh chat. I also saw that those chats don't test errors, which is why the error messages are covered by the automated tests instead.
- **What I will learn next on my own:** How to measure tool selection instead of judging it from a few chats, for example by running the same prompts many times and counting the right calls, before step 17 adds evals.
