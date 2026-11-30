//! Real paths of files dropped on the window, on Windows.
//!
//! The window keeps Tauri's native drag and drop off, because it would take
//! over every drag inside the page (the palette, snippets and variables). Page
//! drops only give the page `File` objects without paths, and a workspace has
//! to be opened where it is so changes can be written back to it.
//!
//! So the page hands the dropped `File`s back to WebView2 with
//! `chrome.webview.postMessageWithAdditionalObjects`, and WebView2 reports the
//! path of each. Only files the user really dropped (or picked) have one: a
//! `File` a script makes up has no path, so nothing else can be smuggled in.
//! The paths are added to the fs scope, exactly as if they had been chosen in
//! a file dialog, and sent back to the page.

use std::path::PathBuf;

use tauri::{Emitter, Manager, Runtime, WebviewWindow};
use tauri_plugin_fs::FsExt;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2File, ICoreWebView2WebMessageReceivedEventArgs2,
};
use webview2_com::{WebMessageReceivedEventHandler, take_pwstr};
use windows::core::{Interface, PWSTR};

/// The message the page sends along with the dropped files.
const MESSAGE: &str = "ai-editor:dropped-files";
/// The event the paths come back in.
pub const EVENT: &str = "dropped-files";

pub fn listen<R: Runtime>(window: &WebviewWindow<R>) -> tauri::Result<()> {
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    window.with_webview(move |platform| {
        // SAFETY: COM calls on the WebView2 objects of this window, made on the
        // thread `with_webview` runs us on (the one that owns them).
        let registered = unsafe {
            platform.controller().CoreWebView2().and_then(|core| {
                let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut message = PWSTR::null();
                    if args.TryGetWebMessageAsString(&mut message).is_err()
                        || take_pwstr(message) != MESSAGE
                    {
                        return Ok(());
                    }
                    let Ok(args) = args.cast::<ICoreWebView2WebMessageReceivedEventArgs2>() else {
                        return Ok(());
                    };
                    let objects = args.AdditionalObjects()?;
                    let mut count = 0;
                    objects.Count(&mut count)?;
                    let mut paths = Vec::new();
                    for index in 0..count {
                        let Ok(file) = objects.GetValueAtIndex(index)?.cast::<ICoreWebView2File>()
                        else {
                            continue;
                        };
                        let mut path = PWSTR::null();
                        file.Path(&mut path)?;
                        let path = PathBuf::from(take_pwstr(path));
                        if path.is_file() && app.fs_scope().allow_file(&path).is_ok() {
                            paths.push(path);
                        }
                    }
                    let _ = app.emit_to(&label, EVENT, paths);
                    Ok(())
                }));
                let mut token = 0;
                core.add_WebMessageReceived(&handler, &mut token)
            })
        };
        if let Err(error) = registered {
            eprintln!("Dropping files to open them won't work: {error}");
        }
    })
}
