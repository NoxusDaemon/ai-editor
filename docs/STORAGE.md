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
| Rust | `src-tauri/src/vault.rs` | The database: create, open (verifying the key), write a batch of changes in one transaction, list and read runs, rekey, close. Unit-tested against real SQLCipher. |
| Rust | `src-tauri/src/lib.rs` | Typed commands (`vault_probe`, `vault_create`, `vault_open`, `vault_resume`, `vault_close`, `vault_write`, `vault_runs`, `vault_run`, `vault_change_password`), each checking the path is in the fs scope. Work runs off the main thread, since opening derives the key. |
| Rust | `src-tauri/src/dropped.rs` | Real paths of files dropped on the window (Windows), see below. |
| Rust | `src-tauri/sqlcipher/` | Builds SQLCipher. |
| TS | `app/services/vault.ts` | The `Vault` service the stores use; `test/unit/fakes.ts` has an in-memory one. |
| TS | `app/stores/vault.ts` | Which workspace is open; diffs the workspace against what was last written and writes the changed rows; import and export. |

**Tables:** `meta` (format version, active session, snippet sidebars), `sessions` (one JSON row per session, so an edit rewrites one session, not the workspace; archived sessions stay here, marked by an `archivedAt` field in their JSON), `runs` (saved runs, with a small summary column for listing), `memories` (store-memory entries). Deleting a session deletes its runs and memories in the same transaction. Rust stores the JSON as it gets it; the frontend validates it with zod when reading it back, and leaves rows it can't read untouched.

**Durability:** WAL journal with `synchronous = FULL`, so each committed batch survives a crash or power cut. **Exclusive locking**, so a second window or app instance can't open the same workspace and overwrite it. A failed write is retried every 3 s; closing the workspace or the window asks before giving up on changes that couldn't be written.

**Encryption:** SQLCipher 4 defaults: AES-256-CBC, HMAC-SHA512 per page, PBKDF2-HMAC-SHA512 with 256,000 iterations. The whole file is encrypted, schema included, so unlike per-row encryption nothing leaks about how many sessions or runs there are or how big they are. The password crosses IPC once, when the file is opened, created or rekeyed, and the app doesn't keep it.

**Page reloads:** the open workspace belongs to the app, not the page, so a reload (the dev server after a code change, or the webview restarting the page) leaves it open. The reloaded page asks for it with `vault_resume` and shows it again without the password, as the page could already read and write it. Before unloading, the page sends its last edits. Opening the workspace again by hand also works: `vault_open` closes the copy held open and reopens it with the password. Nothing of this outlives the launch.

**Switching workspaces:** opening or creating another workspace first writes the open one's last changes, then holds writes back until the editor shows the new one, so a late edit (a streamed reply, say) can never be written into the wrong file.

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
