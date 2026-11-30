# AI Editor

A desktop editor for designing agentic conversations with models in [LM Studio](https://lmstudio.ai) or on any server with an OpenAI-compatible API, local or remote (OpenAI, OpenRouter, Ollama, llama.cpp, vLLM, LiteLLM, …). Lay out a conversation as a flow chart: segments that talk to the model, conditions, loops, parallel branches, variables, memory, retrieval (RAG) and questions for the user, with containers that share settings. Zoom into any segment to edit its system, user and assistant blocks as a classic prompt editor. Everything lives in one encrypted workspace file that is written as you work.

Built with Nuxt 4, Nuxt UI 4, Pinia, Vue Flow and Tauri 2. See [docs/FLOWS.md](docs/FLOWS.md) for the full guide.

## Features

- **Flow canvas** – each session is a graph that a run walks from Start, like a state machine. Pan, zoom and a minimap. Cards show more detail as you zoom in. Problems with the flow show on the cards before you run it. Undo and redo cover every edit (flows with very large documents keep fewer undo steps).
- **Zoom in to edit** – click a node and the canvas zooms into it, opening its editor at full size. Escape zooms back out.
- **Segments** – messages for the model, templated with `{{placeholders}}`.
  - Each segment can use its own model, temperature and token limit, or inherit them from its group or the flow.
  - Choose how much of the conversation it sees: all of it, the last few messages, or none.
  - **Setup only** segments run but leave nothing in the conversation; later steps read their output.
  - **Structured output**: a JSON Schema the reply must match, constrained by the server where it supports that, and validated, with automatic retries that show the model what was wrong.
  - An **On error** path for when a segment fails.
- **Logic**
  - **Conditions**: first matching case, or else.
  - **Loops**: a number of times, for each item, or while true, with a limit.
  - **Set variables**: for state machines. Or **constants**: an unconnected node whose values (plain text, numbers, or `{{ }}` for anything else) every node can read all run long as `const.<name>`.
  - **Ask user**: human in the loop.
  - **Paths at the same time**: connect an output to as many steps as you like and they all run at once; connect several paths into a step and it waits for them, then carries on with all of them. Each path works on its own copy of the conversation and variables, and paths merge in a fixed order (their places on the canvas), so a run comes out the same whichever finishes first. Paths that went another way aren't waited for. A segment several paths lead into sees what each produced, so it can rank, compare, pick from or classify them, or **score each path** (1–10 by default, with reasons) so a condition after it can branch on the best score or the winning path. A condition several paths lead into can compare them itself (`paths.critic.score > paths.fan.score`, `best(paths, "score") == "critic"`), and adds a case per path in one click. Loops can run every iteration at once. One flow setting limits how many replies are generated at the same time.
  - Cycles are allowed, with a step limit as a safety net.
  - A small, safe expression language (no `eval`) for conditions and placeholders.
- **Groups** – containers whose system prompt, model, sampling, context and setup-only settings apply to every segment inside, nested groups included. Memory and knowledge placed in a group feed everything in it.
- **Memory** – notes, the recent conversation, or a store of facts. Each segment has *Reads* and *Writes* switches for every store, and **Recall** and **Remember** steps search a store (latest, keyword or by meaning) and add, replace or forget entries. Structured (JSON) output is saved as readable `Field: value` lines rather than JSON, and saved entries can be edited in place, even while a run is going. A store can keep its entries between runs, saved (and encrypted) with the workspace; undo never rolls them back. Markers in a zoomed-in segment show where memory and knowledge go into its prompt and what they hold, or what they recalled in the last run.
- **Knowledge (RAG)**
  - Import or paste documents.
  - Chunking with overlap.
  - Keyword (BM25), semantic (embeddings from the model server, cached) or hybrid (reciprocal rank fusion) search, optionally preferring varied passages (MMR).
  - Numbered passages for citations, and a test search box.
- **Edit while it runs** – changes to steps the run hasn't reached yet (messages, conditions, connections) apply to this run; anything already sent to the model carries on as it was.
- **Run panel** – every run is saved in the workspace and can be looked at again later; opening a workspace shows each session's latest run again. The panel can be resized, pinned or folded to the edge, and opened full-size. It shows every step with exactly what was sent to the model, with recalled memory and knowledge highlighted where they went, the streamed reply and reasoning, retrieved passages and scores, attempts and timing. Also the conversation as it built up, the variables and node outputs (as a tree you can fold), and the output. A segment's Send streams its reply into the run too, including full-size. The canvas highlights the running node, the path taken and the memory connections that were used.
- **Templates** – conversation, chatbot with memory, knowledge Q&A, router, draft–critique–revise loop, several perspectives (fan-out and fan-in), best of three (score the paths, branch on the best), summarise in parts (a parallel loop), and structured extraction.
- **Prompt blocks** – inside a segment, system, user and assistant messages in a rich Markdown editor. Drag to reorder, change a block's role, copy or remove it.
- **Snippets** – trays of reusable text. Drag a snippet into any prompt and it lands as a word of its own, with a space after it so the next one can follow. Drag text onto a sidebar (from a prompt, a reply or another app) to make it a snippet. Group snippets under named section headings, and switch on Arrange to reorder snippets and headings. Snippets are never sent to the model.
- **Snippet sidebars** – two more trays at the left and right window edges, shared by every session and saved with the workspace.
- **Side panels** – the run panel, both snippet sidebars and the settings column of a zoomed-in segment or knowledge node work the same way: drag the inner edge to resize (double-click it for the default width; widths are remembered), pin one open beside the canvas, or unpin it to fold it to a labelled rail that slides the panel in when you point at or click it. The run panel and the settings column can also be closed with their ×; reopen the settings column from the settings button in the zoomed-in header.
- **Sessions** – one tab per conversation. Double-click or press F2 to rename, right-click to duplicate, archive or delete. Hovering over a tab while dragging text switches to it.
  - **Archive** – closing a tab (its ×, a middle-click, or Delete) archives the session instead of deleting it. It keeps its flow, saved runs, memory and undo history, and just leaves the tab bar. Archiving stops a run that is going on in it. Archiving the last tab opens a new session in its place.
  - The archive button at the right end of the tabs shows how many sessions are archived and lists them, most recently archived first (with a filter once there are more than six). Click one to open it again as the last tab, or delete it from there.
  - **Deleting** a session (right-click › Delete, Shift + Delete, or from the archive) removes it with its runs and memory, after asking if it holds anything you made.
- **Streaming replies** – in a segment, Send (Ctrl/⌘ + Enter) runs the flow up to it, so it gets exactly what a run gives it: the conversation from the segments before it, what the paths that meet there produced, variables, memory and knowledge. Steps before it reuse their earlier replies when nothing they are sent has changed. The reply goes into the last assistant block: an empty one is filled in, and one with text is carried on, so Stop then Send continues the same reply. A new block is added only when the conversation ends with your message. Stop at any time and keep the partial text. Regenerate, to the left of Send or Continue, writes the last reply again. Reply blocks also have Regenerate of their own, and Continue from the caret (Ctrl/⌘ + Shift + Enter), which keeps the text before the caret and writes the rest again. Reasoning ("thinking") output is shown separately and saved with the reply. Tokens per second are shown when it finishes.
  - **Earlier replies are kept** – Regenerate and Continue from the caret write a new version of the block and keep the reply as it was, so ‹ 2 / 3 › in the block's header goes back to any earlier reply. The version shown is the one sent, so the conversation carries on from the one you pick. You can switch while a reply is being written: it keeps going into its own version, and the badge says which. Editing changes only the version shown, and a version can be deleted on its own. A reply stopped or failing before any text goes back to the one before it. Versions are kept in the block, not in the saved runs, so deleting runs never loses one; a block keeps its last 50.
  - **Editable thinking** – a reply's thinking can be edited like its text: delete what the model shouldn't follow, or write where it should go, then Continue thinking from the caret (Ctrl/⌘ + Shift + Enter in the thinking). The model thinks on from the thinking before the caret and writes the reply again, as a new version. Add thinking writes the start of a reply's thinking for the model to carry on. Carrying a reply on sends its thinking first, so the reply follows it, and Regenerate thinks afresh; earlier replies are sent without theirs. It works with models that think in `<think>` tags (Qwen3, DeepSeek R1, QwQ, …): with LM Studio the app formats the prompt itself, and with an OpenAI-compatible server it depends on the server and the model's template (llama.cpp's server carries it on; hosted APIs don't take reasoning back).
- **Model servers** – choose in Settings where replies come from:
  - **LM Studio**, through its own SDK: "any loaded model" when none is chosen, and Continue carries a reply on with the model's own prompt template.
  - **An OpenAI-compatible API**, by its base URL: hosted services (OpenAI, OpenRouter, Groq, …) or servers on your machine or network (Ollama, llama.cpp's server, vLLM, LiteLLM, LM Studio's own `/v1`). Chat streams with structured output (`response_format`), embeddings, and reasoning from the `reasoning_content` or `reasoning` fields or from `<think>` tags at the start of a reply. With no model chosen, requests name none, so the server uses its default (LM Studio and llama.cpp's server the loaded model, without loading another); a server that requires a model gets the first one it lists. Fields a server rejects (`stream_options`, `response_format`) are left out from then on. Continue sends the reply so far as the last, assistant message: servers that support that (LM Studio, llama.cpp's server, and many hosted APIs) carry it on, others may start a new reply.
  - An API key is kept in the workspace, encrypted with it, for the address it was entered for, so it is never sent anywhere else.
  - **Local only** until you switch on *Allow remote servers*: the app then connects only to servers on this computer (`localhost`, `*.localhost`, `127.0.0.1`), and the window's security policy blocks everything else as well. Switching it on asks first and reloads the window, which keeps the workspace open; switching it off applies at once.
- **Encrypted workspaces** – a workspace is one file (`.aivault`, a SQLCipher database) holding every session and its memory. It always has a password, and the whole file is encrypted.
  - Every change is written into it as you make it, a fraction of a second later, each batch in one transaction. There is no Save, no "unsaved changes", and nothing to lose in a crash or power cut.
  - No other program can open a workspace while the app has it open.
  - File → Change password re-encrypts it.
- **Several windows** – File → New window (Ctrl/⌘ + Shift + N) opens another window; starting the app again while it runs does the same. Each window shows a workspace of its own, or the same one as another window.
  - **The same workspace in two windows** – opening a workspace another window has open shows it without asking for the password again (the start screen lists them). Changes made in one window appear in the other a moment later, and changes both make at once are merged: edits to different sessions, nodes, blocks or settings all stay. If both change the very same thing (the same text, say), the other window's version is kept and this window's is kept too, as a copy of the session in a new tab. A session deleted in one window while the other still had unwritten changes to it stays. Each window keeps its own tab shown and its own undo history, and undo never takes back another window's change.
  - **Copy and move between workspaces** – right-click a tab (or use ⋯ on an archived session) › Copy to or Move to, and pick a workspace open in another window. The session goes with its saved runs and memory; an archived one goes into that workspace's archive. Moving deletes the original only once the copy is written, so nothing is lost if it fails. A session that is running can be copied, but has to be stopped before it is moved. Snippets work the same way: right-click a snippet, or a section heading to take its snippets along, and they go to the same side of the other workspace, under a heading of the same name (snippets it already has are left out).
- **Nothing remembered** – the app keeps no list of recent files and never reopens one by itself: open the workspace, or drop it on the window, each time you start. Closing it (File → Close workspace) goes back to the start screen.
- **Import and export** – export the current session or all of them as JSON or as a password-encrypted `.aienc` file, and import those into any workspace (File menu, or drop the file on the window). Exporting all sessions includes the archived ones, which import into the archive. Workspace files from earlier versions of the app import the same way.
- **Safety nets** – closing a tab only archives its session, and there is a confirmation before deleting a session with content. If writing fails, the app says so, keeps trying, and asks before closing without the last changes. Text copied from the app is cleared off the clipboard when the window it was copied from closes, unless something else has been copied since.
- Light and dark themes, keyboard shortcuts, works offline.

### Keyboard shortcuts

| Action | Shortcut |
| --- | --- |
| Run / stop the flow (Send / stop inside a segment) | Ctrl/⌘ + Enter |
| Back from a zoomed-in node | Escape |
| Continue a reply from the caret | Ctrl/⌘ + Shift + Enter |
| Undo / redo flow edits | Ctrl/⌘ + Z / Ctrl/⌘ + Shift + Z |
| Delete / duplicate / group selected nodes | Delete / Ctrl/⌘ + D / Ctrl/⌘ + G |
| Write pending changes now (they are written as you go anyway) | Ctrl/⌘ + S |
| Open a workspace | Ctrl/⌘ + O |
| New window | Ctrl/⌘ + Shift + N |
| New session | Ctrl/⌘ + T |
| Rename / archive / delete the focused tab | F2 / Delete / Shift + Delete |

## Getting started

Prerequisites: [Bun](https://bun.sh), [Rust](https://www.rust-lang.org/tools/install) (1.89 or later) and the [Tauri system dependencies](https://v2.tauri.app/start/prerequisites/), whose C compiler also builds SQLCipher (no OpenSSL or Perl needed). For generation, either LM Studio with its local server enabled and **CORS turned on** (`lms server start --cors`), or any server with an OpenAI-compatible API: on this computer any will do, on another one it must accept requests from other origins (CORS). Semantic and hybrid retrieval also need an embedding model on that server, such as `nomic-embed-text`.

```bash
bun install
bun run dev           # desktop app with hot reload
```

The app only runs in its desktop window: it relies on Tauri for files, the clipboard and the window, so `http://localhost:3000` in a browser won't work.

Choose the model server in Settings (the gear icon):

- **LM Studio**: its address defaults to `ws://127.0.0.1:1234`. The app talks to LM Studio over WebSocket, but the `http://` address LM Studio shows works too, with or without `/v1`: the app connects to the same host and port.
- **OpenAI-compatible API**: the base URL, usually ending in `/v1` (for example `https://api.openai.com/v1`, `https://openrouter.ai/api/v1`, `http://127.0.0.1:11434/v1` for Ollama, `http://127.0.0.1:8080/v1` for llama.cpp's server, `http://127.0.0.1:8000/v1` for vLLM), and an API key if the server needs one. The app sends requests to a plain-HTTP address on this computer itself, from its Rust side, so such a server needn't allow other origins (CORS). A server on another computer (a hosted API, or one elsewhere on your network) needs *Allow remote servers* switched on, and is called from the window's origin (`http://tauri.localhost` on Windows, `tauri://localhost` on macOS and Linux), so it must allow that with CORS. Hosted APIs generally do; for Ollama elsewhere on your network, add the origin to `OLLAMA_ORIGINS`.

## Scripts

| Command | What it does |
| --- | --- |
| `bun run dev` | Desktop app with hot reload |
| `bun run test` | All tests (~3 s): unit tests in Node plus component tests in a Nuxt environment |
| `bun run test:watch` | Tests in watch mode |
| `bun run lint` / `lint:fix` | ESLint (Nuxt config with stylistic rules) |
| `bun run typecheck` | `vue-tsc` over the app and tests |
| `bun run check` | Lint, typecheck and test |
| `bun run build` | Desktop installers in `src-tauri/target/release/bundle/` |
| `bun run frontend:dev` / `frontend:build` | Just the Nuxt dev server or static bundle that Tauri loads (run for you by `dev` and `build`) |

## VS Code

Open the folder and install the recommended extensions when prompted. The workspace settings make ESLint the formatter for JS, TS and Vue, run clippy in rust-analyzer, and set up Tailwind IntelliSense for Nuxt UI. Every script above is also a task (Terminal › Run Task); Ctrl+Shift+B runs `bun run dev`.

Debug configurations (Run and Debug view):

| Configuration | What it does |
| --- | --- |
| Tauri: dev | `bun run dev`, plus breakpoints in Vue/TS on Windows. No extra extensions needed |
| Tauri: Rust + WebView (Windows) | Breakpoints in Rust and in Vue/TS in one session |
| Tauri: Rust (Windows) / (macOS/Linux) | Just the Rust side |
| Vitest: current file | Debugs the test file open in the editor |

Debugging Rust needs the C/C++ extension on Windows or CodeLLDB on macOS and Linux (both recommended). Those configurations build with cargo and start the Nuxt dev server, which keeps running between sessions, so Vue changes hot reload while Rust changes need a restart. Stop `bun run dev` before any of them: they all use port 3000.

## Architecture

```
app/
├── lib/          Pure domain logic, no Vue or I/O (fully unit-tested)
│   ├── workspace.ts   Sessions and sidebars
│   ├── blocks.ts      Message and snippet blocks, and what a segment's Send sends
│   ├── flow/          The flow model and its interpreter (see docs/FLOWS.md)
│   │   ├── types.ts        Nodes, edges, settings and defaults
│   │   ├── graph.ts        Connection rules, path order, reachability, nesting, inherited settings, context sources
│   │   ├── engine.ts       Runs a flow: paths split and merge, or only up to a segment; the model, embeddings and questions are passed in
│   │   ├── migrate.ts      Turns v4 Parallel and Join nodes into plain wiring
│   │   ├── expression.ts   Safe expression language (template.ts fills in {{placeholders}})
│   │   ├── json-schema.ts  Structured-output validation (CSP-safe) and JSON extraction
│   │   ├── retrieval.ts    Chunking, BM25, embedding similarity, rank fusion, MMR
│   │   ├── validate.ts     Checks shown on the canvas before a run
│   │   └── templates.ts    Starter flows
│   ├── schema.ts      Session and export validation (zod), and migration from older formats
│   ├── merge.ts       Three-way merge of sessions and snippets changed in two windows at once
│   ├── sidebars.ts    Snippets copied or moved to another workspace's sidebars
│   ├── document.ts    Exported files: bytes ⇄ sessions, detecting JSON vs encrypted
│   ├── crypto.ts      PBKDF2 + AES-GCM envelope
│   ├── think.ts       Takes inline <think> reasoning out of streamed replies, and writes it back to carry it on
│   ├── network.ts     Which addresses are on this computer, and the local-only connection policy
│   └── batch.ts       Coalesces streamed tokens into periodic UI updates
├── services/     Side effects behind interfaces
│   ├── vault.ts       The workspace database, through the app's typed vault commands, and other windows' changes to it
│   ├── windows.ts     Opening another app window
│   ├── files.ts       Tauri dialogs, fs plugin, dropped files' paths, atomic writes for exports
│   ├── llm.ts         The model server chosen in Settings; LM Studio SDK (lazy-loaded): chat, structured output, embeddings
│   ├── openai.ts      OpenAI-compatible APIs over fetch: streamed chat, structured output, embeddings
│   ├── localHttp.ts   fetch through the app's local_http commands, for servers on this computer
│   ├── clipboard.ts   Clipboard plugin: secret copies, clearing copied text on quit
│   └── container.ts   Service registry, so stores can be tested with fakes
├── stores/       Pinia stores
│   ├── workspace.ts   Sessions, flows, sidebars, every edit to them, and undo history
│   ├── vault.ts       The open workspace: creating, unlocking, writing every change, merging other windows' changes, API keys, import and export
│   ├── transfer.ts    Copying and moving sessions and snippets to a workspace open in another window
│   ├── generation.ts  Model lists, and a segment's Send (streaming, cancellation)
│   ├── flowRun.ts     Running flows: the engine wired to the model server, the Ask dialog and the run panel
│   ├── flowView.ts    Which node is zoomed into, viewports and panels (never saved)
│   └── settings.ts    Per-device preferences (localStorage)
├── plugins/
│   ├── services.ts    Wires real services, modals and toasts into the registry
│   └── connections.ts Holds the window to this computer while remote servers aren't allowed
├── composables/  Shortcuts, file drop target, window title, close guard, clipboard clean-up
└── components/   UI (Nuxt UI); flow/ holds the canvas, node cards and each node's editor
src-tauri/        Tauri shell: dialog, fs, clipboard and single-instance plugins, the vault commands (src/vault.rs), which window shows which workspace (src/workspaces.rs), dropped files' paths (src/dropped.rs), write_file_atomic, and requests to model servers on this computer (src/local_http.rs)
  sqlcipher/      Builds SQLCipher with its LibTomCrypt crypto provider
test/unit/        Node tests for lib, services and stores
test/nuxt/        Component tests rendered in a real Nuxt app
```

Data flows one way: components read store state and call store actions; stores use services; services touch the outside world.

## Workspaces, file formats and security

A workspace is a SQLCipher 4 database (`.aivault`). The whole file is encrypted, page by page, with SQLCipher's defaults: AES-256-CBC with an HMAC-SHA512 on every page, keyed by PBKDF2-HMAC-SHA512 (256,000 iterations) of the password. Nothing in it is readable without the password, not even which tables it has. Any SQLCipher 4 tool can open it with the password.

- It holds a row per session, open or archived (its flow as JSON), and the snippet sidebars. The app writes only what changed, each batch in one transaction, with the write-ahead log synced to disk on every commit.
- The file is opened in exclusive locking mode, so no other program can open it at the same time and overwrite it.
- The app reaches it through a few typed commands (`vault_open`, `vault_write`, …; see `src-tauri/src/lib.rs`), never raw SQL. The password goes to SQLCipher when the file is opened or created and is not kept by the app.
- **Several windows, one process.** Every window runs in the one app process (starting the app again only asks the running one for a window, through the single-instance plugin), which opens each workspace file once. Windows showing the same workspace share that connection. Each session and snippet row has a revision, kept in memory: a window's write names the revision it was based on, and if another window changed the row since, nothing is written and the window gets the row as it is now, merges it with its own changes and writes again. Every write is sent to the other windows showing the workspace, through a channel only that window's page holds. A workspace closes when the last window showing it closes it.
- SQLCipher is built from source with its LibTomCrypt crypto provider (`src-tauri/sqlcipher`), so building needs only a C compiler.

Sessions are exported as JSON:

```json
{ "format": "ai-editor", "version": 5, "sessions": [{ "id": "…", "title": "…", "model": "…", "flow": { "settings": {}, "nodes": [], "edges": [] } }], "sidebars": { "left": [], "right": [] } }
```

An archived session also has `"archivedAt"`: when it was archived, in milliseconds since 1970. Open sessions leave it out, so the field needed no new format version; versions of the app from before the archive ignore it and show archived sessions as tabs.

A message block with earlier replies also has `"versions"`, its other versions in order without the one shown, and `"version"`, where the one shown goes among them, counting from 0 (left out when it is the last). Its `"content"` is still the version shown and sent, and blocks with a single version leave both out, so these needed no new format version either: versions of the app from before ignore them and keep the reply shown.

A reply with thinking also has `"reasoning"`, the thinking of the version shown, and a kept version with thinking is `{ "content": …, "reasoning": … }` instead of just its text. Replies without thinking leave it out. Versions of the app from before ignore `"reasoning"`, and drop the kept versions if any of them has thinking, keeping the reply shown.

A workspace's session rows hold the same session JSON.

Exports are either that JSON or encrypted (`.aienc`): an `AIEDITOR` header recording the format version and PBKDF2 iteration count, followed by a random salt, IV and the AES-256-GCM ciphertext of that JSON. The header is authenticated, so tampering is detected. Keys are derived with PBKDF2-SHA256 at 600,000 iterations (OWASP 2023).

Workspace files from earlier versions of the app (JSON, `.aienc`, and the original app's headerless encrypted files) import as sessions. Node fields missing from a file take their defaults, and damaged flows are repaired on load: references to missing groups, edges that break the rules and duplicate keys are fixed.

- **No history of files.** The app keeps no list of recent files and never reopens one by itself (a page reload during a launch shows the workspace that is still open, without asking for the password again; nothing survives quitting). It can only touch files picked in a dialog or dropped on the window during this launch: that is the fs plugin's whole scope, and it is forgotten when the app quits. The vault commands and `write_file_atomic` (atomic writes for exports) check the same scope. What earlier versions kept (the recent files list, remembered dialog selections, the crash-recovery copy) is deleted on startup.
- **Windows trust each other.** All windows share one capability (`main` and `window-*`) and the same fs scope, so a file picked in one window can be reached from another. A workspace one window has unlocked can be shown in another without its password (`vault_attach`), and sessions and snippets can be copied into it (`vault_copy_sessions`, `vault_write_to`), but only workspaces open in a window of this launch, at paths in that scope. `window_open` opens another window of the app's own page and nothing else.
- **Dropping a workspace** opens it where it is, on Windows. The window keeps Tauri's native drag and drop off, because it would take over drags inside the page, so the page hands dropped files to WebView2, which reports their real paths to the app (`src-tauri/src/dropped.rs`), to that window only. Only files the user actually dropped or picked have a path, so a script can't make one up. Elsewhere, dropped exports are imported from their contents, and a workspace has to be opened from the File menu.
- Sidebar snippets, knowledge documents and memory entries live in the workspace file, so they are encrypted with it. Only preferences (the model server and its address, the default model, which sidebars are pinned) are kept in local storage. Embedding vectors are cached in memory only.
- API keys for OpenAI-compatible servers are kept in the workspace file, encrypted with it, never in local storage, and are not part of exports. Each is stored under the server address it was entered for and only sent there, so pointing Settings at another address doesn't hand it the key. With no workspace open there is nowhere to keep one.
- **Remote servers are off by default.** The app then refuses any server address that isn't on this computer, and adds a second Content Security Policy to the window that only allows connections to the app and to `localhost`, `*.localhost` and `127.0.0.1` (`plugins/connections.ts`). The browser enforces both policies and a policy can't be lifted once added, so switching *Allow remote servers* on reloads the window, after asking.
- **Requests to model servers on this computer** go through the app (`src-tauri/src/local_http.rs`) rather than the window, so those servers needn't allow other origins. The `local_http_send` command only sends GET or POST over plain HTTP to `localhost`, `*.localhost` or `127.0.0.1`, at an address ending in `/models`, `/chat/completions` or `/embeddings`, with no headers but `Content-Type` and `Authorization`. Every name resolves to this computer, redirects aren't followed and proxies aren't used, so it can't reach anything the window's security policy keeps it from.
- With a remote server, everything sent to the model goes to it: prompts, and the memory, knowledge and run values put into them, and the documents embedded for semantic search.
- Knowledge documents are imported through the same dialog-scoped file access.
- Flow expressions and placeholders are interpreted by the app, never run as code. They can only read the run's own values and call a fixed set of functions.
- Text copied from an open workspace (Ctrl+C/X, the context menu or a copy button) is written as plain text marked sensitive, so Windows keeps it out of clipboard history (Win+V) and cloud sync, and clipboard managers on macOS and Linux are asked to skip it.
- When a window closes, the app clears the clipboard if it still holds text copied from that window.
- A strict Content Security Policy only lets the page load scripts, styles, fonts and images from the app itself. Its connections are limited to this computer unless remote servers are allowed (above); either way, the app only connects to the server chosen in Settings. Icons are bundled, so nothing else is fetched from the internet at runtime.

## License

GPLv3
