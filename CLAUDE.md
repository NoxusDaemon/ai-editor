# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

AI Editor is a desktop app (Tauri 2 shell, Nuxt 4 SPA with `ssr: false`, Nuxt UI 4, Pinia, Vue Flow) for designing agentic conversations as flow charts and running them against models in LM Studio or on any server with an OpenAI-compatible API, local or remote. Bun is the package manager. User-facing behaviour is documented in [README.md](README.md) (features, file format, security model) and [docs/FLOWS.md](docs/FLOWS.md) (flow semantics, prompt assembly, expression language).

## Commands

```bash
bun install               # also runs `nuxt prepare`, which generates .nuxt/ (tsconfig and eslint config depend on it)
bun run dev               # Tauri window + Nuxt dev server on localhost:3000; Vue hot reloads, Rust changes rebuild
bun run check             # lint + typecheck + test
bun run lint              # ESLint; `bun run lint:fix` to autofix
bun run typecheck         # vue-tsc -b over app/ and test/
bun run test              # all Vitest tests (both projects, ~3 s)
bunx vitest run test/unit/flow-engine.test.ts   # one file
bunx vitest run test/unit/flow-expression.test.ts -t "missing paths"   # tests by name
bunx vitest run --project unit                  # just the Node project
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings   # Rust check CI runs
cargo test --manifest-path src-tauri/Cargo.toml   # Rust tests (vault, atomic writes); CI doesn't run them
```

CI (`.github/workflows/ci.yml`) runs lint, typecheck, test and `frontend:build` on Ubuntu, and clippy with `-D warnings` on Windows.

- The frontend only works inside the Tauri window: it needs Tauri APIs for files, clipboard and window, so `http://localhost:3000` in a browser can't be used to check UI changes. Verify with tests and ask the user to check the app.
- Starting a Nuxt dev server (`bun run dev`, `bun run frontend:dev`, the VS Code debug configs) when one is already running takes port 3000 over by killing the existing one, which breaks the user's running `tauri dev`. Check for a listener on port 3000 first.
- On Windows, `cargo build` can't replace `src-tauri/target/debug/ai-editor.exe` while the app is running.
- The app is single-instance (`tauri-plugin-single-instance`): starting it again opens another window in the running one. That includes `tauri dev` while an installed build of AI Editor runs, since both share the identifier.
- TypeScript stays on 6.x: `vue-tsc` needs the TypeScript JS API, which TypeScript 7 doesn't ship.

## Architecture

Data flows one way: components read store state and call store actions, stores use services, services touch the outside world. `app/lib/` is pure domain logic with no Vue or I/O.

**Imports and the two test projects.** `vitest.config.ts` defines two projects. `unit` (`test/unit/`) runs in plain Node with only the `~` alias and no Nuxt auto-imports, so everything in `app/lib/`, `app/services/` and `app/stores/` imports explicitly (`vue`, `pinia`, `~/lib/...`, sibling stores). Components, composables and `app/utils/` (UI metadata such as node and block labels and icons, directives, injection keys) rely on Nuxt auto-imports. `nuxt` (`test/nuxt/`) renders components in a real Nuxt app with happy-dom; mount them with `mountInApp` from `test/nuxt/mount.ts`, which wraps them in `<UApp>` so overlays, toasts and tooltips work.

**Services.** Stores reach side effects (the workspace database, files, LLM, dialogs and toasts, clipboard) only through the `Services` interfaces in `app/services/container.ts` (`useServices()`). `app/plugins/services.ts` wires the real implementations, with dialogs built on Nuxt UI overlays. Store tests call `createFakeServices()` from `test/unit/fakes.ts`. A new side effect needs all three: the interface, the real wiring and the fake.

**Flow engine.** `app/lib/flow/engine.ts` (`runFlow`) interprets a flow step by step on copies of it: `RunInput.latest` (wired in `flowRun.ts` to a deep watch on the session's flow) hands it the flow as edited, read before each step, before following edges, and again when a waiting segment gets its model slot, so edits apply to whatever hasn't been sent yet. The model, embeddings, Ask dialog and events are injected through `RunDeps`; `app/stores/flowRun.ts` wires them to the services and the run panel. `validate.ts` produces the problems shown on the canvas and blocks runs on errors. `graph.ts` holds connection rules, nesting and settings inheritance (flow → outer groups → inner groups → segment).

**No code generation at runtime.** The CSP (`src-tauri/tauri.conf.json`) has no `unsafe-eval`, and flows can come from untrusted files. Expressions (`expression.ts`, `template.ts`) and JSON Schema validation (`json-schema.ts`) are interpreters for that reason; don't introduce `eval`, `new Function`, or libraries that compile code (such as Ajv).

**Editing and undo.** Every flow edit is a `stores/workspace.ts` action that calls `checkpoint(sessionId, coalesceKey?)` before mutating. History is per session, stored as JSON snapshots; edits sharing a coalesce key in quick succession (typing) form one undo step. Streamed replies, and their reasoning (saved on the message block, per version, and sent back only when that reply is carried on), are not undo steps. Runtime-only state (abort controllers, streaming stats, zoom and viewports) lives in `generation`, `flowRun` and `flowView`, never in the saved `Workspace`.

**Streaming.** Tokens accumulate in plain strings and reach the UI through `lib/batch.ts` every `STREAM_FLUSH_MS` (50 ms). Don't append tokens to text read back from the Markdown editor, which normalises it.

**Workspaces and persistence.** A workspace is a SQLCipher database (`.aivault`), always password-protected, opened or dropped every launch (nothing remembers where it is). `stores/vault.ts` diffs the workspace (one JSON row per session, plus meta) against what it last wrote and writes changed rows ~300 ms after an edit through `services/vault.ts` → the typed `vault_*` commands → `src-tauri/src/vault.rs` (one transaction per batch, WAL, exclusive lock). There is no Save or dirty state. The open vault lives in the Rust state, not the page: after a page reload (any dev-server full reload) `useWindowGuard` calls `vault.resume()` (`vault_resume`) to show it again without the password. All windows run in one process: `src-tauri/src/workspaces.rs` holds each open vault once and which window (`main`, `window-N`) shows it, and the vault commands act on the calling window's vault. Windows showing the same vault share it: writes name each row's base revision (in memory in `vault.rs`) and are refused with the current rows if another window changed them, and every write is sent to the other windows through the `vault_watch` channel; `stores/vault.ts` merges both (`lib/merge.ts`, undo history rebased) and writes again. `stores/transfer.ts` copies and moves sessions (with runs and memories, `vault_copy_sessions`) and snippets to a vault another window shows. Each window keeps its own `activeId`, undo history and runs. `lib/schema.ts` holds the zod schemas: `FILE_VERSION` is 5, `parseSession` reads stored rows, `parseWorkspace` reads exported files and migrates v1–v4 ones (`lib/flow/migrate.ts` turns v4 Parallel/Join nodes into plain wiring), and newer versions are rejected. A format change bumps `FILE_VERSION`, keeps the old schema with a migration, and updates the README's format section. JSON and `.aienc` files (`lib/document.ts`, `lib/crypto.ts`: authenticated `AIEDITOR` header, PBKDF2-SHA256 600k, AES-256-GCM) are only for import and export. See docs/STORAGE.md.

**Tauri security model.** The webview can only touch files picked in a dialog or dropped on the window during this launch (the fs plugin scope; nothing persists it). Dropped files' paths come from WebView2 (`src-tauri/src/dropped.rs`), since native drag and drop stays off for the page's own drags. The vault commands and `write_file_atomic` (atomic export writes) check the same scope. SQLCipher is built with LibTomCrypt by `src-tauri/sqlcipher` (no OpenSSL/Perl). App commands are listed in `src-tauri/build.rs`, so each needs an `allow-<command>` permission in `src-tauri/capabilities/default.json`, like plugin commands. Adding a command means: the handler, `generate_handler!`, the `build.rs` list and the capability (which covers every window: `main` and `window-*`). Keep permissions minimal; the README's security section describes this model.

**Offline.** Icons are bundled at build time (`icon.provider: 'none'`), found by scanning `app/**/*.{vue,ts}`, so icon names must appear literally in source (`i-lucide-*`), not be assembled at runtime. The CSP in `tauri.conf.json` allows connections to any address (`connect-src` takes `http: https: ws: wss:`) so that remote model servers can be allowed at all; everything else (scripts, styles, fonts, images) comes from the app only. Remote servers are off by default (`settings.allowRemote`): `plugins/connections.ts` then adds a `<meta>` CSP limiting `connect-src` to the app and this computer (`lib/network.ts`, which `createLlmProvider` also checks). Browsers enforce both policies and can't drop an added one, so allowing remote servers reloads the page through the `page` service (it writes pending vault changes first). `services/llm.ts` picks the server kind from Settings per request: LM Studio, for which it lazy-loads `@lmstudio/sdk`, keeps one client, and probes the server before connecting to work around a bug in the SDK's browser build; or `services/openai.ts`, `fetch` with streamed server-sent events against an OpenAI-compatible API (no SDK). Its `fetch` is `appFetch` (`services/localHttp.ts`): plain HTTP to this computer (`isLocalHttp`) goes through the `local_http_send`/`local_http_cancel` commands (`src-tauri/src/local_http.rs`, reqwest without TLS, every name resolved to loopback, only the OpenAI endpoints), so local servers needn't send CORS headers; everything else is the window's `fetch`. API keys for those servers live in the open workspace (`stores/vault.ts`, meta row `apiKeys`, by normalised server address), never in localStorage or exports. Dependencies imported by the app go in `vite.optimizeDeps.include` in `nuxt.config.ts` so the dev server doesn't reload on first use.

## Conventions

- ESLint's stylistic rules are the formatter (no Prettier): single quotes, no semicolons, no trailing commas, 1TBS braces.
- User-visible changes update README.md and, for flows, docs/FLOWS.md in the same change.
- Commit messages: imperative, sentence-case subject (e.g. "Make saves crash-safe, add crash recovery and recent files"), with a body for larger changes.
