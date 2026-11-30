// Workspaces live in SQLCipher databases (`vault.rs`) that the user picks in a
// dialog or drops on a window every time: nothing remembers where they are.
// The app reaches them through a handful of typed commands, never raw SQL, and
// only at paths in the fs plugin's scope, which holds just the files picked in
// a dialog or dropped on a window during this launch.
//
// The app can have several windows, all in this one process: starting it again
// opens another. Each window shows one workspace or none; windows showing the
// same workspace share its connection and are told about each other's changes
// (`workspaces.rs`). Sessions and snippets can be copied between workspaces
// open in different windows.
//
// Exports and imports of JSON and `.aienc` files go through the fs plugin and
// `write_file_atomic`. The clipboard plugin keeps text copied from the app out
// of clipboard history and clears it on quit.
//
// Requests to model servers on this computer go through `local_http.rs`, so
// those servers needn't allow other origins (CORS).
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use percent_encoding::percent_decode_str;
use serde::Serialize;
use tauri::ipc::{Channel, InvokeBody, Request};
use tauri::{AppHandle, Manager, RunEvent, Runtime, State, Webview, WebviewWindow, WindowEvent};
use tauri_plugin_fs::FsExt;

#[cfg(windows)]
mod dropped;
mod local_http;
mod vault;
mod workspaces;

use local_http::{LocalHttp, local_http_cancel, local_http_send};
use vault::{Op, Probe, RunSummary, SessionCopy, Vault, VaultError, Written};
use workspaces::{Message, OpenWorkspace, Opened, Registry, Watcher};

// The SQLCipher library libsqlite3-sys links against is built by this crate.
use sqlcipher_tomcrypt as _;

/// Replaces `path` without ever leaving it half-written: the bytes go to a
/// temporary file next to it, which is flushed to disk and then renamed over
/// the original. A crash mid-save leaves either the old file or the new one.
fn replace_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let name = path
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "not a file path"))?;
    let mut temp_name = OsString::from(".");
    temp_name.push(name);
    temp_name.push(".tmp");
    let temp = path.with_file_name(temp_name);

    let result = File::create(&temp)
        .and_then(|mut file| {
            file.write_all(bytes)?;
            file.sync_all()
        })
        .and_then(|()| fs::rename(&temp, path));
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

/// Atomic counterpart of the fs plugin's `write_file`, with the same scope:
/// only files the user picked in a dialog. The path travels in a header so the
/// bytes can be sent as a raw body rather than a JSON number array.
#[tauri::command]
fn write_file_atomic<R: Runtime>(webview: Webview<R>, request: Request<'_>) -> Result<(), String> {
    let path = request
        .headers()
        .get("path")
        .and_then(|value| value.to_str().ok())
        .map(|value| PathBuf::from(percent_decode_str(value).decode_utf8_lossy().into_owned()))
        .ok_or("missing file path")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected the file contents as raw bytes".into());
    };
    if !webview.fs_scope().is_allowed(&path) {
        return Err(format!(
            "{} has not been chosen in a file dialog",
            path.display()
        ));
    }
    replace_file(&path, bytes)
        .map_err(|error| format!("Could not write {}: {error}", path.display()))
}

impl Watcher for Channel<Message> {
    fn send(&self, message: Message) {
        // A page that has gone (reloaded, closed) can't be told anything.
        let _ = Channel::send(self, message);
    }
}

/// The open workspaces, and which window shows which.
#[derive(Default)]
struct Workspaces(Arc<Mutex<Registry<Channel<Message>>>>);

fn lock<T>(slot: &Mutex<T>) -> MutexGuard<'_, T> {
    slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// An error the frontend can tell apart by `kind`, e.g. to say "Incorrect password".
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CommandError {
    kind: &'static str,
    message: String,
}

impl CommandError {
    fn other(message: impl Into<String>) -> Self {
        Self {
            kind: "other",
            message: message.into(),
        }
    }
}

impl From<VaultError> for CommandError {
    fn from(error: VaultError) -> Self {
        let kind = match error {
            VaultError::WrongPassword => "wrongPassword",
            VaultError::Locked => "locked",
            VaultError::NotAWorkspace => "notAWorkspace",
            VaultError::NewerVersion(_) => "newerVersion",
            VaultError::Sqlite(_) | VaultError::Io(_) => "other",
        };
        Self {
            kind,
            message: error.to_string(),
        }
    }
}

type CommandResult<T> = Result<T, CommandError>;

/// Paths the user chose in a dialog or dropped on a window during this launch.
fn chosen<R: Runtime>(webview: &Webview<R>, path: &str) -> CommandResult<PathBuf> {
    let path = PathBuf::from(path);
    if webview.fs_scope().is_allowed(&path) {
        Ok(path)
    } else {
        Err(CommandError::other(format!(
            "{} has not been chosen in a file dialog or dropped on the window.",
            path.display()
        )))
    }
}

/// Runs database work off the main thread: opening derives the key, which takes a moment.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> CommandResult<T> + Send + 'static,
) -> CommandResult<T> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| CommandError::other(error.to_string()))?
}

/// Runs `work` on the registry, off the main thread, for the calling window.
async fn registry<R: Runtime, T: Send + 'static>(
    webview: &Webview<R>,
    state: &State<'_, Workspaces>,
    work: impl FnOnce(&mut Registry<Channel<Message>>, &str) -> CommandResult<T> + Send + 'static,
) -> CommandResult<T> {
    let window = webview.label().to_owned();
    let registry = state.0.clone();
    blocking(move || work(&mut lock(&registry), &window)).await
}

#[tauri::command]
async fn vault_probe<R: Runtime>(webview: Webview<R>, path: String) -> CommandResult<Probe> {
    let path = chosen(&webview, &path)?;
    blocking(move || Ok(vault::probe(&path)?)).await
}

/// Sends this window's page what other windows change in the workspace it shows.
#[tauri::command]
async fn vault_watch<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Workspaces>,
    on_message: Channel<Message>,
) -> CommandResult<()> {
    registry(&webview, &state, move |registry, window| {
        registry.watch(window, on_message);
        Ok(())
    })
    .await
}

#[tauri::command]
async fn vault_create<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Workspaces>,
    path: String,
    password: String,
) -> CommandResult<u64> {
    let path = chosen(&webview, &path)?;
    registry(&webview, &state, move |registry, window| {
        if registry.is_open(&path) {
            return Err(CommandError::other(
                "That workspace is open in a window. Choose another file.",
            ));
        }
        let created = Vault::create(&path, &password)?;
        Ok(registry.adopt(window, created)?)
    })
    .await
}

/// Opens a workspace with its password, or shows it if another window has it open.
#[tauri::command]
async fn vault_open<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Workspaces>,
    path: String,
    password: String,
) -> CommandResult<Opened> {
    let path = chosen(&webview, &path)?;
    let window = webview.label().to_owned();
    let slot = state.0.clone();
    blocking(move || {
        if let Some(opened) = lock(&slot).attach(&window, &path)? {
            return Ok(opened);
        }
        // Deriving the key takes a moment: other windows keep writing meanwhile.
        let (opened, contents) = Vault::open(&path, &password)?;
        let path = opened.path().to_owned();
        let vault = lock(&slot).adopt(&window, opened)?;
        Ok(Opened {
            vault,
            path,
            contents,
        })
    })
    .await
}

/// Shows a workspace another window has open, without its password: it is
/// already unlocked in this app. `None` if no window has it open.
#[tauri::command]
async fn vault_attach<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Workspaces>,
    path: String,
) -> CommandResult<Option<Opened>> {
    let path = chosen(&webview, &path)?;
    registry(&webview, &state, move |registry, window| {
        Ok(registry.attach(window, &path)?)
    })
    .await
}

/// A reload (in development, or the webview restarting the page) starts the
/// page over, but the workspace its window showed stays open and unlocked for
/// the rest of this launch. The page picks it up again instead of finding it locked.
#[tauri::command]
async fn vault_resume<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Workspaces>,
) -> CommandResult<Option<Opened>> {
    registry(&webview, &state, |registry, window| {
        Ok(registry.resume(window)?)
    })
    .await
}

/// Stops showing the workspace in this window; it closes once no window shows it.
#[tauri::command]
async fn vault_close<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Workspaces>,
) -> CommandResult<()> {
    registry(&webview, &state, |registry, window| {
        Ok(registry.detach(window)?)
    })
    .await
}

#[tauri::command]
async fn vault_write<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Workspaces>,
    ops: Vec<Op>,
) -> CommandResult<Written> {
    registry(&webview, &state, move |registry, window| {
        Ok(registry.write(window, ops)?)
    })
    .await
}

/// The workspaces open in other windows, to copy or move sessions and snippets to.
#[tauri::command]
async fn vault_others<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Workspaces>,
) -> CommandResult<Vec<OpenWorkspace>> {
    registry(&webview, &state, |registry, window| {
        Ok(registry.others(window))
    })
    .await
}

/// Copies sessions of this window's workspace, with their runs and memories,
/// into a workspace open in another window.
#[tauri::command]
async fn vault_copy_sessions<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Workspaces>,
    target: String,
    sessions: Vec<SessionCopy>,
) -> CommandResult<()> {
    let target = chosen(&webview, &target)?;
    registry(&webview, &state, move |registry, window| {
        Ok(registry.copy_sessions(window, &target, sessions)?)
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Peeked {
    value: Option<String>,
    revision: u64,
}

/// A meta row (the snippets) of a workspace open in another window, to add to it.
#[tauri::command]
async fn vault_peek_meta<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Workspaces>,
    target: String,
    key: String,
) -> CommandResult<Peeked> {
    let target = chosen(&webview, &target)?;
    registry(&webview, &state, move |registry, _| {
        let (value, revision) = registry.peek_meta(&target, &key)?;
        Ok(Peeked { value, revision })
    })
    .await
}

/// Writes to a workspace open in another window, e.g. snippets added to it.
#[tauri::command]
async fn vault_write_to<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Workspaces>,
    target: String,
    ops: Vec<Op>,
) -> CommandResult<Written> {
    let target = chosen(&webview, &target)?;
    registry(&webview, &state, move |registry, window| {
        Ok(registry.write_to(window, &target, ops)?)
    })
    .await
}

#[tauri::command]
async fn vault_runs<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Workspaces>,
    session_id: String,
) -> CommandResult<Vec<RunSummary>> {
    registry(&webview, &state, move |registry, window| {
        Ok(registry.with(window, |vault| vault.runs(&session_id))?)
    })
    .await
}

#[tauri::command]
async fn vault_run<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Workspaces>,
    id: String,
) -> CommandResult<Option<String>> {
    registry(&webview, &state, move |registry, window| {
        Ok(registry.with(window, |vault| vault.run(&id))?)
    })
    .await
}

#[tauri::command]
async fn vault_change_password<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Workspaces>,
    password: String,
) -> CommandResult<()> {
    registry(&webview, &state, move |registry, window| {
        Ok(registry.with(window, |vault| vault.change_password(&password))?)
    })
    .await
}

/// Labels of windows opened after the first ("main"); the capability covers `window-*`.
static NEXT_WINDOW: AtomicU64 = AtomicU64::new(1);

/// Opens another window, like the first, showing no workspace yet.
fn open_window<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let mut config = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or("The app has no window configuration.")?;
    config.label = format!("window-{}", NEXT_WINDOW.fetch_add(1, Ordering::Relaxed));
    let window = tauri::WebviewWindowBuilder::from_config(app, &config)
        .and_then(|builder| builder.build())
        .map_err(|error| format!("Could not open a window: {error}"))?;
    listen_for_drops(&window).map_err(|error| error.to_string())
}

/// Opens another window (File › New window).
#[tauri::command]
async fn window_open<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    open_window(&app)
}

/// Earlier versions remembered every file ever opened, through the
/// persisted-scope plugin. Nothing is remembered now, so drop that list.
fn forget_remembered_files(app: &tauri::App) {
    if let Ok(dir) = app.path().app_data_dir() {
        for name in [".persisted-scope", ".persisted-scope-asset"] {
            let _ = fs::remove_file(dir.join(name));
        }
    }
}

#[cfg(windows)]
fn listen_for_drops<R: Runtime>(window: &WebviewWindow<R>) -> tauri::Result<()> {
    dropped::listen(window)
}

#[cfg(not(windows))]
fn listen_for_drops<R: Runtime>(_window: &WebviewWindow<R>) -> tauri::Result<()> {
    Ok(())
}

pub fn run() {
    let app = tauri::Builder::default()
        // First, so a second launch hands over before anything else starts.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = open_window(&app) {
                    eprintln!("{error}");
                }
            });
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(Workspaces::default())
        .setup(|app| {
            app.manage(LocalHttp::new()?);
            forget_remembered_files(app);
            if let Some(window) = app.get_webview_window("main") {
                listen_for_drops(&window)?;
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::Destroyed = event {
                // The page writes and lets go of its workspace as it closes; this
                // covers a window that went without (and stops sending it changes).
                let registry = window.state::<Workspaces>().0.clone();
                let label = window.label().to_owned();
                tauri::async_runtime::spawn_blocking(move || {
                    if let Err(error) = lock(&registry).forget(&label) {
                        eprintln!("Closing the workspace of {label}: {error}");
                    }
                });
            }
        })
        .invoke_handler(tauri::generate_handler![
            write_file_atomic,
            vault_probe,
            vault_watch,
            vault_create,
            vault_open,
            vault_attach,
            vault_resume,
            vault_close,
            vault_write,
            vault_others,
            vault_copy_sessions,
            vault_peek_meta,
            vault_write_to,
            vault_runs,
            vault_run,
            vault_change_password,
            window_open,
            local_http_send,
            local_http_cancel
        ])
        .build(tauri::generate_context!())
        .expect("error while starting AI Editor");
    app.run(|app, event| {
        if let RunEvent::Exit = event {
            lock(&app.state::<Workspaces>().0).close_all();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ai-editor-{name}-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn replaces_existing_file_and_leaves_no_temp_file() {
        let dir = temp_dir("replace");
        let path = dir.join("work.json");
        fs::write(&path, b"old contents that are longer").unwrap();

        replace_file(&path, b"new").unwrap();

        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn keeps_original_when_writing_fails() {
        let dir = temp_dir("fail");
        let path = dir.join("work.json");
        fs::write(&path, b"original").unwrap();
        // A directory where the temp file should go makes creating it fail.
        fs::create_dir(dir.join(".work.json.tmp")).unwrap();

        assert!(replace_file(&path, b"new").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"original");
        fs::remove_dir_all(dir).unwrap();
    }
}
