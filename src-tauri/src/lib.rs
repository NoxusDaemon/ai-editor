// Workspaces live in SQLCipher databases (`vault.rs`) that the user picks in a
// dialog or drops on the window every time: nothing remembers where they are.
// The app reaches them through a handful of typed commands, never raw SQL, and
// only at paths in the fs plugin's scope, which holds just the files picked in
// a dialog or dropped on the window during this launch.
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
use std::sync::{Arc, Mutex, MutexGuard};

use percent_encoding::percent_decode_str;
use serde::Serialize;
use tauri::ipc::{InvokeBody, Request};
use tauri::{Runtime, State, Webview};
use tauri_plugin_fs::FsExt;

#[cfg(windows)]
mod dropped;
mod local_http;
mod vault;

use local_http::{LocalHttp, local_http_cancel, local_http_send};
use vault::{Contents, Op, Probe, RunSummary, Vault, VaultError};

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

/// The open workspace, if any.
#[derive(Default)]
struct VaultState(Arc<Mutex<Option<Vault>>>);

fn lock(slot: &Mutex<Option<Vault>>) -> MutexGuard<'_, Option<Vault>> {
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

/// Paths the user chose in a dialog or dropped on the window during this launch.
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

fn same_file(a: &Path, b: &Path) -> bool {
    a == b || matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(a), Ok(b)) if a == b)
}

fn open_vault() -> CommandError {
    CommandError::other("No workspace is open.")
}

/// Swaps in a newly opened vault, closing the previous one.
fn adopt(slot: &mut Option<Vault>, next: Vault) {
    if let Some(previous) = slot.replace(next)
        && let Err(error) = previous.close()
    {
        eprintln!("Closing the previous workspace: {error}");
    }
}

#[tauri::command]
async fn vault_probe<R: Runtime>(webview: Webview<R>, path: String) -> CommandResult<Probe> {
    let path = chosen(&webview, &path)?;
    blocking(move || Ok(vault::probe(&path)?)).await
}

#[tauri::command]
async fn vault_create<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, VaultState>,
    path: String,
    password: String,
) -> CommandResult<()> {
    let path = chosen(&webview, &path)?;
    let slot = state.0.clone();
    blocking(move || {
        let mut slot = lock(&slot);
        if slot
            .as_ref()
            .is_some_and(|open| same_file(open.path(), &path))
        {
            return Err(CommandError::other(
                "That workspace is open. Choose another file.",
            ));
        }
        let created = Vault::create(&path, &password)?;
        adopt(&mut slot, created);
        Ok(())
    })
    .await
}

#[tauri::command]
async fn vault_open<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, VaultState>,
    path: String,
    password: String,
) -> CommandResult<Contents> {
    let path = chosen(&webview, &path)?;
    let slot = state.0.clone();
    blocking(move || {
        let mut slot = lock(&slot);
        // Held open from before the page reloaded (the page asks to resume it,
        // but may not have): close it so it can be opened again, with the password.
        if slot
            .as_ref()
            .is_some_and(|open| same_file(open.path(), &path))
            && let Some(stale) = slot.take()
        {
            stale.close()?;
        }
        let (opened, contents) = Vault::open(&path, &password)?;
        adopt(&mut slot, opened);
        Ok(contents)
    })
    .await
}

/// The workspace that is open, for a page that has reloaded.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Resumed {
    path: PathBuf,
    contents: Contents,
}

/// A reload (in development, or the webview restarting the page) starts the
/// page over, but the workspace stays open and unlocked here for the rest of
/// this launch. The page picks it up again instead of finding it locked.
#[tauri::command]
async fn vault_resume(state: State<'_, VaultState>) -> CommandResult<Option<Resumed>> {
    let slot = state.0.clone();
    blocking(move || {
        let slot = lock(&slot);
        let Some(vault) = slot.as_ref() else {
            return Ok(None);
        };
        Ok(Some(Resumed {
            path: vault.path().to_owned(),
            contents: vault.contents()?,
        }))
    })
    .await
}

#[tauri::command]
async fn vault_close(state: State<'_, VaultState>) -> CommandResult<()> {
    let slot = state.0.clone();
    blocking(move || {
        if let Some(vault) = lock(&slot).take() {
            vault.close()?;
        }
        Ok(())
    })
    .await
}

#[tauri::command]
async fn vault_write(state: State<'_, VaultState>, ops: Vec<Op>) -> CommandResult<()> {
    let slot = state.0.clone();
    blocking(move || Ok(lock(&slot).as_mut().ok_or_else(open_vault)?.write(ops)?)).await
}

#[tauri::command]
async fn vault_runs(
    state: State<'_, VaultState>,
    session_id: String,
) -> CommandResult<Vec<RunSummary>> {
    let slot = state.0.clone();
    blocking(move || {
        Ok(lock(&slot)
            .as_ref()
            .ok_or_else(open_vault)?
            .runs(&session_id)?)
    })
    .await
}

#[tauri::command]
async fn vault_run(state: State<'_, VaultState>, id: String) -> CommandResult<Option<String>> {
    let slot = state.0.clone();
    blocking(move || Ok(lock(&slot).as_ref().ok_or_else(open_vault)?.run(&id)?)).await
}

#[tauri::command]
async fn vault_change_password(
    state: State<'_, VaultState>,
    password: String,
) -> CommandResult<()> {
    let slot = state.0.clone();
    blocking(move || {
        Ok(lock(&slot)
            .as_mut()
            .ok_or_else(open_vault)?
            .change_password(&password)?)
    })
    .await
}

/// Earlier versions remembered every file ever opened, through the
/// persisted-scope plugin. Nothing is remembered now, so drop that list.
fn forget_remembered_files(app: &tauri::App) {
    use tauri::Manager;
    if let Ok(dir) = app.path().app_data_dir() {
        for name in [".persisted-scope", ".persisted-scope-asset"] {
            let _ = fs::remove_file(dir.join(name));
        }
    }
}

#[cfg(windows)]
fn listen_for_drops(app: &tauri::App) -> tauri::Result<()> {
    use tauri::Manager;
    match app.get_webview_window("main") {
        Some(window) => dropped::listen(&window),
        None => Ok(()),
    }
}

#[cfg(not(windows))]
fn listen_for_drops(_app: &tauri::App) -> tauri::Result<()> {
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(VaultState::default())
        .setup(|app| {
            use tauri::Manager;
            app.manage(LocalHttp::new()?);
            forget_remembered_files(app);
            Ok(listen_for_drops(app)?)
        })
        .invoke_handler(tauri::generate_handler![
            write_file_atomic,
            vault_probe,
            vault_create,
            vault_open,
            vault_resume,
            vault_close,
            vault_write,
            vault_runs,
            vault_run,
            vault_change_password,
            local_http_send,
            local_http_cancel
        ])
        .run(tauri::generate_context!())
        .expect("error while running AI Editor");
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
