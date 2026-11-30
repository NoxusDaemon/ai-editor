# Storage (November 2026)

How workspaces are stored, and why that changed from the October 2026 plan.

## The decision

A workspace is one SQLCipher database file (`.aivault`), written as the user works. It replaced saving the whole workspace as a JSON or `.aienc` file.

The October plan kept files and added atomic saves, a crash-recovery copy and recent files. That still left a document model: "Untitled" workspaces, a Save button, an autosave switch, "unsaved changes" warnings, and a recovery copy of the work sitting in the webview's IndexedDB. Recent files and the persisted-scope plugin also meant the app remembered where every workspace was and could read it again after a restart, which undermined the encryption: the file was protected by a password, but anything running in the webview could find it again. Both are gone:

- **Always written.** Every edit lands in the database a fraction of a second later (300 ms after the last change, at least every 2 s while changes keep coming), each batch in one transaction. There is nothing to save and nothing to lose in a crash.
- **Always encrypted.** Every workspace has a password (at least 8 characters). There is no plaintext mode to get wrong.
- **Nothing remembered.** The user opens or drops the workspace every time the app starts. The fs scope holds only what was picked or dropped during this launch.

## How it works

| Layer | File | What it does |
| --- | --- | --- |
| Rust | `src-tauri/src/vault.rs` | The database: create, open (verifying the key), write a batch of changes in one transaction (refused if a row changed since the revision it was based on), list and read runs, copy sessions with their runs and memories from another database, rekey, close. Unit-tested against real SQLCipher. |
| Rust | `src-tauri/src/workspaces.rs` | Which window shows which open database; tells the other windows showing one what a write changed. Unit-tested. |
| Rust | `src-tauri/src/lib.rs` | Typed commands (`vault_probe`, `vault_watch`, `vault_create`, `vault_open`, `vault_attach`, `vault_resume`, `vault_close`, `vault_write`, `vault_others`, `vault_copy_sessions`, `vault_peek_meta`, `vault_write_to`, `vault_runs`, `vault_run`, `vault_change_password`) acting on the calling window's workspace, each checking paths are in the fs scope; `window_open`. Work runs off the main thread, since opening derives the key. |
| Rust | `src-tauri/src/dropped.rs` | Real paths of files dropped on the window (Windows), see below. |
| Rust | `src-tauri/sqlcipher/` | Builds SQLCipher. |
| TS | `app/services/vault.ts` | The `Vault` service the stores use; `test/unit/fakes.ts` has an in-memory one that also plays other windows. |
| TS | `app/stores/vault.ts` | Which workspace this window shows; diffs it against what was last written and writes the changed rows; merges other windows' changes; import and export. |
| TS | `app/lib/merge.ts` | Three-way merge of JSON (sessions, snippets) and in-place updates of the store's objects. |
| TS | `app/stores/transfer.ts` | Copying and moving sessions and snippets to a workspace another window shows. |

**Tables:** `meta` (format version, active session, snippet sidebars), `sessions` (one JSON row per session, so an edit rewrites one session, not the workspace; archived sessions stay here, marked by an `archivedAt` field in their JSON), `runs` (saved runs, with a small summary column for listing), `memories` (store-memory entries). Deleting a session deletes its runs and memories in the same transaction. Rust stores the JSON as it gets it; the frontend validates it with zod when reading it back, and leaves rows it can't read untouched.

**Durability:** WAL journal with `synchronous = FULL`, so each committed batch survives a crash or power cut. **Exclusive locking**, so no other program can open the same workspace and overwrite it; the app's own windows share one connection (below). A failed write is retried every 3 s; closing the workspace or the window asks before giving up on changes that couldn't be written.

**Encryption:** SQLCipher 4 defaults: AES-256-CBC, HMAC-SHA512 per page, PBKDF2-HMAC-SHA512 with 256,000 iterations. The whole file is encrypted, schema included, so unlike per-row encryption nothing leaks about how many sessions or runs there are or how big they are. The password crosses IPC once, when the file is opened, created or rekeyed, and the app doesn't keep it.

**Page reloads:** the open workspace belongs to the app, not the page, so a reload (the dev server after a code change, or the webview restarting the page) leaves it open. The reloaded page asks for its window's workspace with `vault_resume` and shows it again without the password, as the page could already read and write it. Before unloading, the page sends its last edits. Opening the workspace again by hand also works: it is shown again as it is. Nothing of this outlives the launch.

**Switching workspaces:** opening or creating another workspace first writes the open one's last changes, then holds writes back until the editor shows the new one, so a late edit (a streamed reply, say) can never be written into the wrong file.

## Several windows

The user can have several windows, each showing a workspace of its own or the same one as another window, and copy or move sessions and snippets between them (November 2026).

**One process.** Every window runs in the one app process: File › New window opens one (`window_open`), and starting the app again only asks the running app for a window (`tauri-plugin-single-instance`). The alternative, separate processes, would have needed shared locking on the file, a way for the processes to tell each other about changes, and a way to hand sessions over between them. In one process the registry in `workspaces.rs` simply owns each open database once, so a file stays locked against other programs, and copying between workspaces is a call between two connections it holds. Development builds share the single-instance lock with an installed copy (same identifier): with the installed app running, `tauri dev` opens a window in it instead of starting.

**What each window keeps to itself:** the tab shown (the `activeId` meta row is written by every window, last one wins, and only read on opening), undo history, runs going on and their streaming state, the run panel and viewports. Everything else (sessions, their order and archive state, snippets, API keys) is shared.

**Showing a workspace another window has open** needs no password (`vault_attach`): it is unlocked in this process already, and every window could reach it through the same commands. The start screen lists the workspaces open in other windows. Closing it in one window (or closing the window) only stops showing it there; the file closes when no window shows it.

**Changes between windows.** Each session and meta row has a revision, kept in memory while the file is open (it starts at 0 for every row on opening, so nothing is stored for it). A window writes its changed rows naming the revision each was based on; `Vault::write` refuses the whole batch if any row has another revision now and returns those rows as they are. Every batch written is sent to the other windows showing the workspace (a `Channel` each page registers with `vault_watch`; a page that reloads registers a new one), with the new revision.

A window receiving a change compares it with what it last knew of the row (its `written` copy) and what it shows:

- No changes here: it takes the other window's version, updating its objects in place (`reconcile`), so editors and selections stay put.
- Changes here not yet written: a three-way merge (`lib/merge.ts`) with what it last knew as the base. Objects merge key by key, and lists of things with ids (nodes, edges, blocks, snippets) item by item, so changes to different parts never clash; the merged session goes through `parseSession`, which repairs what only the two together break (an edge to a node the other window deleted). A value both changed differently is a real conflict: the other window's version is written already and stays, and this window's version of the whole session is kept as a copy in a new tab, with a message. Snippets both changed are kept twice.
- Its undo history is rebased the same way (each snapshot gets the other window's change), so undo never takes another window's change back.
- Deleted there but changed here: it stays, and is written back. Deleted here but changed there: it stays too. Deleting wins only over an unchanged row.
- Tab order merges as a list: the other window's arrangement if it moved tabs, else this one's, with tabs only one side has after the tab they follow.

A write refused because another window wrote the same rows first does the same with the rows it gets back, then writes again (up to five times in a row before reporting an error and retrying later). Messages that arrive while a window is still opening the workspace are kept and applied once it shows it, skipping what it read already.

**Copying and moving.** A session is copied with `vault_copy_sessions`: the page sends the session JSON under a new id (flows keep their node ids, so saved runs still match), and Rust adds it after the target's sessions with copies of its runs and memories under new ids, in one transaction, then tells the target's windows. Archived sessions stay archived, so they land in the target's archive. A move is that copy, then deleting the original through the usual write, so a failure leaves the session in one place or both, never neither. Moving a session that is running or generating is refused (copying copies it as last written). Snippets are added by the page: it reads the target's `sidebars` row and revision (`vault_peek_meta`), adds the snippet, or a heading with its snippets, under a heading of the same name, and writes it based on that revision (`vault_write_to`), reading again if another window changed it meanwhile.

## Building SQLCipher without OpenSSL

The usual Rust route, `rusqlite` with `bundled-sqlcipher-vendored-openssl`, compiles OpenSSL, which needs Perl on Windows (and Git's Perl can't build it for MSVC). SQLCipher also supports LibTomCrypt as its crypto provider. The `sqlcipher-src` crate ships both as C sources; `src-tauri/sqlcipher` compiles them with `cc` into a static library named `sqlcipher`, and `libsqlite3-sys` (feature `sqlcipher`, bundled bindings) links it. The file format is the same as any SQLCipher 4 build. The build takes about 40 s from clean and only reruns when that crate's build script changes.

Compile options: no extension loading, temporary tables in memory only, SQLCipher's logging compiled out (decryption failures are returned as errors).

## Dropping a workspace

A workspace has to be opened where it is, so changes can be written back. Tauri's native drag and drop would give the path, but on Windows it takes over every drag inside the page (the palette, snippets and variables use HTML drag and drop), so it stays off, and page drops only give `File` objects without paths.

Instead the page passes the dropped `File`s to WebView2 with `chrome.webview.postMessageWithAdditionalObjects`, and WebView2 reports each one's real path to Rust, which adds it to the fs scope (as a dialog would) and sends it back to the page. Only files the user actually dropped or picked have a path, so a script can't use this to reach other files. The message also reaches Tauri's IPC handler, which logs one harmless console error for it.

On macOS and Linux there is no equivalent: dropped exports are imported from their contents, and a dropped workspace shows a message to open it from the File menu.

## Import and export

JSON and `.aienc` files (`lib/document.ts`, `lib/crypto.ts`, `lib/schema.ts`) stay as the portable format: export one session or all of them (archived ones included, still marked as archived), import into any workspace. Importing with no workspace open creates a new one for it. Imported sessions get new ids, so importing the same file twice gives two copies rather than clashes. Old workspace files import the same way, including the original app's headerless encrypted files.

## What was removed

- `services/recovery.ts` (the IndexedDB copy of unsaved work) and `stores/document.ts`.
- `tauri-plugin-persisted-scope`, the recent files list, "reopen the last file", and the autosave switch. On startup the app deletes what earlier versions left: the `.persisted-scope` files in the app data folder, the recent-files keys in localStorage, and the recovery database.

## Trade-offs

- A forgotten password loses the workspace. Exports are the backup.
- While a workspace is open, SQLite keeps a `-wal` file next to it (encrypted too). Closing the workspace folds it back in and removes it.
- A workspace is no longer a text file that can be diffed or hand-edited; export to JSON for that.
- Undo history stays in memory and is lost when the workspace closes.
