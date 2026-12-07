# Step 03 notes

**Live MCP URL:** https://learn-mcp-step-03.mtalha-dev.workers.dev/mcp

- `compatibility_date` is 2026-12-04, not the day this step was created (2026-12-07), because the pinned Wrangler 4.169.1 runtime supports dates only up to 2026-12-04, and I chose to keep the pinned versions instead of upgrading.
- The `summarize_notes` prompt's optional argument is `category` (call, meeting, follow_up or general), not a tag. The step mentions a tag, but notes already have a category and no tags, so filtering by category reuses that field without adding a new tags field to the note schema.

## Watching a list-changed notice (prompt 3)

What I did: ran `npm run dev`, opened a `subscriptions/listen` stream with curl in one PowerShell window, and called `create_note` in a second window while the stream was open.

What I saw:
- The stream first answered `notifications/subscriptions/acknowledged` (subscription id 1), then waited, sending `: keepalive` lines to keep the connection open.
- As soon as `create_note` saved "Call with Ali at Karachi Foods", the stream printed `notifications/resources/list_changed`.
- The dev server showed `env.NOTES … local`, so the test note went into the simulated KV, not my Cloudflare account.

Why it only works "best-effort" in production: the server is stateless, and the notice travels on an in-memory event bus inside one Worker copy (isolate). Locally there is one copy, so it always arrives. On Cloudflare, a listen stream may be connected to a different copy and miss it. That's fine here, because the notice is only a hint to re-fetch: the notes are safe in KV, and a client that misses it just lists again. If I ever need reliable notices across copies, a Durable Object (step 11) could carry them.

Windows tip: in PowerShell 5.1 I had to pipe the JSON from a here-string into `curl.exe`, because JSON passed inline breaks when it contains spaces.

## Prompts versus skills over MCP (prompt 4)

`summarize_notes` is a prompt with one optional `category` argument. Its message tells the model to page through `list_notes` with `nextCursor` until it is null, keep the notes from the past 7 days, and read each one with `get_note` or from its attached `note://{id}` resource.

Why MCP prompts are rarely used today:
- A prompt only runs when a person finds it and picks it, usually from a slash menu. The model never reaches for it on its own, so most of the time the know-how inside it goes unused.
- Clients show prompts differently, and some don't show them at all, so a server can't count on users ever seeing them.
- A prompt is a one-off message. It can't bring supporting files, and it doesn't stay available for the rest of the task.

How a skill served over MCP (step 10) differs:
- Who picks it: the model. It sees each skill's short name and description and decides when a task needs one. The client may ask the user to approve a skill before it loads.
- When it loads: only when it's needed (progressive disclosure). Until then, only the short description costs context, and the full instructions and any files load on demand.
- Why it works better across clients: it doesn't depend on each client building a slash menu. The procedure travels with the server and is versioned next to the tools it describes, so every client that supports the extension gets the same playbook without the user doing anything. The server can also serve each company its own skill.
- The catch: Skills over MCP is still a Beta extension and client support is rolling out, so the tools must keep working on their own.

## Tool, resource or prompt? (prompt 5)

| Feature | Primitive | Why |
| --- | --- | --- |
| `create_note` | Tool | It changes data (saves a note). Only tools may have side effects: resources are read-only and a prompt only builds a message. The model calls it when the user asks to record something. |
| `delete_note` | Tool | It changes data and can't be undone, so it must be a tool with `destructiveHint: true`, which lets the host ask before running it. |
| `list_notes` | Tool | The model needs it on its own, mid-task, to find ids and page with `limit` and `cursor`. Those are parameters the model chooses, which is what tools are for. |
| `get_note` | Tool | The model reads a note by id when the task needs it, without waiting for anyone to attach it. It also works in every client, including ones that don't show resources. |
| `note://{id}` | Resource (template) | A note is fixed data at a stable address that the user may want to attach to a chat on purpose ("use this note"). The app or user chooses it, not the model. |
| Resource list-changed notice | Notification, not a primitive | It tells listening clients to re-fetch the `note://` list after a save or delete. It carries no data of its own. |
| `summarize_notes` | Prompt | A person starts it on purpose, from a menu, with an optional category. It only writes the opening message, and the model then does the work with the tools. |

**Overlap that is on purpose.** `get_note` and `note://{id}` return the same note, and `list_notes` and `resources/list` list the same notes. I'm keeping both routes: the resource is for the user to attach a note, and the tools are for the model to fetch one. Clients also differ in whether they show resources at all, so the tools keep the server working everywhere.

**What should move:**
- Nothing now. Every feature matches who should control it.
- Later (step 10): move the procedure inside `summarize_notes` (page through every note, filter to 7 days, group by account, list follow-ups) into a skill served over MCP. Then the model can use it whenever a summary is needed, not only when someone picks the prompt. I'd keep the prompt as a thin shortcut until skill support is common.
- Watch in step 4: once notes are per-user, the `note://{id}` read and list must check the signed-in user, the same as the tools do. A URI is an address, not a permission.
- Not worth adding: a resource for the category list. The categories already live in the tools' schema, where the model sees them.

## How each client shows resources and prompts (tested 2026-12-07)

- **Claude Desktop:** the four notes tools work. The `summarize_notes` prompt appears under **+ → Plugins** as "Summarize my notes" and asks for the optional Category argument. I ran it with "call" and it summarized my call note. Screenshots: `claude*.png`.
- **ChatGPT:** the notes tools work, but ChatGPT doesn't show MCP prompts or resources in its interface, so there is no ChatGPT screenshot of them. From OpenAI's documentation:
  - "Plugins primarily use tools." ([MCP server concepts](https://developers.openai.com/plugins/concepts/mcp-server))
  - "An MCP server can also return an optional UI resource for clients that support MCP Apps." ([same page](https://developers.openai.com/plugins/concepts/mcp-server)). ChatGPT uses MCP resources to fetch HTML/JS UI components for widgets, not as a resource picker in the chat ([app quickstart](https://developers.openai.com/plugins/build/app-quickstart)).
  - "A plugin packages an MCP connection for use in ChatGPT. Plugins can also contain skills with reusable instructions." ([Extend with MCP](https://learn.chatgpt.com/docs/extend/mcp)). So OpenAI points reusable workflows to skills inside a plugin rather than MCP prompts in a menu ([Plugins](https://learn.chatgpt.com/docs/plugins)).
- **MCP Inspector:** connected to the live server, the Resources tab lists my notes and the `note://{id}` template, and reading a note returns its title, category, creation time and text as `text/plain`. Screenshot: `inspector-resource.png`.
- **Lesson:** a server can offer tools, resources and prompts, but each client decides which ones it shows. Tools are the only primitive every client uses, which is why the notes stay reachable through tools too.

## Reflection

- **What I learned:** the three MCP primitives and who controls each (tools: the model; resources: the app or user; prompts: the user), and that the same notes can be reached all three ways.
- **What was hard and how I got past it:** finding how each client shows resources and prompts. Claude shows the prompt under + → Plugins, but ChatGPT doesn't show them at all; I tested both myself and checked OpenAI's documentation. Also watching the list-changed notice, which needed two PowerShell windows and here-strings for curl.exe.
- **What I will learn next on my own:** skills over MCP (step 10), since that's where reusable workflows like `summarize_notes` are heading, in Claude and ChatGPT.
