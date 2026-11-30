//! The workspaces open in this app, and which window shows which.
//!
//! Every window of the app runs in this one process, so a workspace file is
//! opened once (SQLCipher's exclusive lock keeps other programs out) and the
//! windows showing it share that connection. A write from one window is sent
//! to the others showing the same workspace, which merge it into what they
//! show. A workspace closes when the last window showing it lets it go.
//!
//! Windows are told about changes through a `Watcher` each (a channel to the
//! page in the app; a recorder in tests), so this module knows nothing of Tauri.

use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::vault::{Change, Contents, Op, Result, SessionCopy, Vault, VaultError, Written};

/// What a window is told.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Message {
    /// Another window changed a workspace this window shows.
    Changes { vault: u64, changes: Vec<Change> },
    /// A workspace was opened or closed somewhere, so the list of open ones changed.
    Workspaces,
}

/// Delivers messages to one window's page.
pub trait Watcher {
    fn send(&self, message: Message);
}

/// A workspace as a window shows it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    /// Tells this workspace's messages apart from those of one shown before.
    pub vault: u64,
    pub path: PathBuf,
    #[serde(flatten)]
    pub contents: Contents,
}

/// A workspace open in some window, as other windows list it.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenWorkspace {
    pub path: PathBuf,
    pub name: String,
    /// How many windows show it.
    pub windows: usize,
}

struct Open {
    id: u64,
    /// The file as it was opened, and canonicalised to recognise it under another spelling.
    path: PathBuf,
    key: PathBuf,
    vault: Vault,
    windows: BTreeSet<String>,
}

fn canonical(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_owned())
}

fn not_open() -> VaultError {
    VaultError::Io(std::io::Error::other("No workspace is open."))
}

fn not_open_elsewhere(path: &Path) -> VaultError {
    VaultError::Io(std::io::Error::other(format!(
        "{} is not open in any window.",
        path.display()
    )))
}

pub struct Registry<W> {
    open: Vec<Open>,
    next_id: u64,
    watchers: HashMap<String, W>,
}

impl<W> Default for Registry<W> {
    fn default() -> Self {
        Self {
            open: Vec::new(),
            next_id: 1,
            watchers: HashMap::new(),
        }
    }
}

impl<W: Watcher> Registry<W> {
    fn find(&self, path: &Path) -> Option<usize> {
        let key = canonical(path);
        self.open.iter().position(|open| open.key == key)
    }

    fn shown_in(&self, window: &str) -> Option<usize> {
        self.open
            .iter()
            .position(|open| open.windows.contains(window))
    }

    fn opened(&self, index: usize) -> Result<Opened> {
        let open = &self.open[index];
        Ok(Opened {
            vault: open.id,
            path: open.path.clone(),
            contents: open.vault.contents()?,
        })
    }

    /// Tells the windows showing workspace `index`, except `except`, what changed.
    fn notify(&self, index: usize, except: Option<&str>, changes: Vec<Change>) {
        if changes.is_empty() {
            return;
        }
        let open = &self.open[index];
        let message = Message::Changes {
            vault: open.id,
            changes,
        };
        for window in &open.windows {
            if Some(window.as_str()) != except
                && let Some(watcher) = self.watchers.get(window)
            {
                watcher.send(message.clone());
            }
        }
    }

    fn broadcast(&self) {
        for watcher in self.watchers.values() {
            watcher.send(Message::Workspaces);
        }
    }

    /// Where `window`'s messages go, e.g. a new page after a reload.
    pub fn watch(&mut self, window: &str, watcher: W) {
        self.watchers.insert(window.to_owned(), watcher);
    }

    /// Stops showing a workspace in `window`, closing it if no other window shows it.
    pub fn detach(&mut self, window: &str) -> Result<()> {
        let Some(index) = self.shown_in(window) else {
            return Ok(());
        };
        self.open[index].windows.remove(window);
        let result = if self.open[index].windows.is_empty() {
            self.open.remove(index).vault.close()
        } else {
            Ok(())
        };
        self.broadcast();
        result
    }

    /// The window closed: it shows nothing and hears nothing any more.
    pub fn forget(&mut self, window: &str) -> Result<()> {
        self.watchers.remove(window);
        self.detach(window)
    }

    /// Whether the file at `path` is open in some window.
    pub fn is_open(&self, path: &Path) -> bool {
        self.find(path).is_some()
    }

    /// Shows the workspace at `path` in `window` if some window has it open:
    /// it is already unlocked in this app. `None` if it isn't open.
    pub fn attach(&mut self, window: &str, path: &Path) -> Result<Option<Opened>> {
        let Some(index) = self.find(path) else {
            return Ok(None);
        };
        if !self.open[index].windows.contains(window) {
            let id = self.open[index].id;
            self.detach(window)?;
            let index = self
                .open
                .iter()
                .position(|open| open.id == id)
                .ok_or_else(not_open)?;
            self.open[index].windows.insert(window.to_owned());
            self.broadcast();
        }
        let index = self.find(path).ok_or_else(not_open)?;
        self.opened(index).map(Some)
    }

    /// Shows a workspace just opened or created in `window`, instead of the one it showed.
    pub fn adopt(&mut self, window: &str, vault: Vault) -> Result<u64> {
        let detached = self.detach(window);
        let id = self.next_id;
        self.next_id += 1;
        let path = vault.path().to_owned();
        self.open.push(Open {
            id,
            key: canonical(&path),
            path,
            vault,
            windows: BTreeSet::from([window.to_owned()]),
        });
        self.broadcast();
        detached.map(|()| id)
    }

    /// The workspace `window` shows, for its page after a reload.
    pub fn resume(&self, window: &str) -> Result<Option<Opened>> {
        self.shown_in(window).map(|index| self.opened(index)).transpose()
    }

    /// Runs `work` on the workspace `window` shows.
    pub fn with<T>(&mut self, window: &str, work: impl FnOnce(&mut Vault) -> Result<T>) -> Result<T> {
        let index = self.shown_in(window).ok_or_else(not_open)?;
        work(&mut self.open[index].vault)
    }

    /// Writes a batch to the workspace `window` shows and tells the other windows showing it.
    pub fn write(&mut self, window: &str, ops: Vec<Op>) -> Result<Written> {
        let index = self.shown_in(window).ok_or_else(not_open)?;
        let mut written = self.open[index].vault.write(ops)?;
        self.notify(index, Some(window), std::mem::take(&mut written.changes));
        Ok(written)
    }

    /// Writes a batch to the workspace at `target`, open in some window, and tells
    /// the windows showing it, e.g. to add snippets to it from another workspace.
    pub fn write_to(&mut self, window: &str, target: &Path, ops: Vec<Op>) -> Result<Written> {
        let index = self.find(target).ok_or_else(|| not_open_elsewhere(target))?;
        let mut written = self.open[index].vault.write(ops)?;
        self.notify(index, Some(window), std::mem::take(&mut written.changes));
        Ok(written)
    }

    /// A meta row of the workspace at `target` and its revision.
    pub fn peek_meta(&self, target: &Path, key: &str) -> Result<(Option<String>, u64)> {
        let index = self.find(target).ok_or_else(|| not_open_elsewhere(target))?;
        self.open[index].vault.peek_meta(key)
    }

    /// Copies sessions of the workspace `window` shows, with their runs and
    /// memories, into another open workspace, and tells the windows showing it.
    pub fn copy_sessions(
        &mut self,
        window: &str,
        target: &Path,
        copies: Vec<SessionCopy>,
    ) -> Result<()> {
        let source = self.shown_in(window).ok_or_else(not_open)?;
        let index = self.find(target).ok_or_else(|| not_open_elsewhere(target))?;
        if index == source {
            return Err(VaultError::Io(std::io::Error::other(
                "The sessions are already in that workspace.",
            )));
        }
        let copies = copies
            .into_iter()
            .map(|copy| Ok((self.open[source].vault.owned(&copy.from)?, copy)))
            .collect::<Result<Vec<_>>>()?
            .into_iter()
            .map(|(owned, copy)| (copy, owned))
            .collect();
        let mut written = self.open[index].vault.add_sessions(copies)?;
        self.notify(index, None, std::mem::take(&mut written.changes));
        Ok(())
    }

    /// The workspaces open in windows, except the one `window` shows.
    pub fn others(&self, window: &str) -> Vec<OpenWorkspace> {
        self.open
            .iter()
            .filter(|open| !open.windows.contains(window))
            .map(|open| OpenWorkspace {
                name: open
                    .path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_else(|| open.path.display().to_string()),
                path: open.path.clone(),
                windows: open.windows.len(),
            })
            .collect()
    }

    /// Closes every workspace, e.g. as the app quits.
    pub fn close_all(&mut self) {
        for open in self.open.drain(..) {
            if let Err(error) = open.vault.close() {
                eprintln!("Closing {}: {error}", open.path.display());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::rc::Rc;

    use super::*;
    use crate::vault::SessionData;

    #[derive(Clone, Default)]
    struct Inbox(Rc<RefCell<Vec<Message>>>);

    impl Watcher for Inbox {
        fn send(&self, message: Message) {
            self.0.borrow_mut().push(message);
        }
    }

    impl Inbox {
        fn changes(&self) -> Vec<Change> {
            self.0
                .borrow_mut()
                .drain(..)
                .flat_map(|message| match message {
                    Message::Changes { changes, .. } => changes,
                    Message::Workspaces => Vec::new(),
                })
                .collect()
        }
    }

    fn temp_path(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ai-editor-workspaces-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir.join("work.aivault")
    }

    fn put(id: &str, data: &str, base: Option<u64>) -> Op {
        Op::PutSession {
            id: id.into(),
            position: 0,
            data: data.into(),
            base,
        }
    }

    fn registry(windows: &[&str]) -> (Registry<Inbox>, Vec<Inbox>) {
        let mut registry = Registry::default();
        let inboxes = windows
            .iter()
            .map(|window| {
                let inbox = Inbox::default();
                registry.watch(window, inbox.clone());
                inbox
            })
            .collect();
        (registry, inboxes)
    }

    #[test]
    fn windows_share_a_workspace_and_hear_each_others_changes() {
        let path = temp_path("share");
        let (mut registry, inboxes) = registry(&["main", "window-1"]);
        registry
            .adopt("main", Vault::create(&path, "pw").unwrap())
            .unwrap();
        registry.write("main", vec![put("a", "one", None)]).unwrap();

        // Already unlocked here: no password, and the same rows.
        let opened = registry.attach("window-1", &path).unwrap().unwrap();
        assert_eq!(opened.contents.sessions[0].data, "one");
        assert_eq!(opened.contents.sessions[0].revision, 1);
        assert_eq!(registry.resume("window-1").unwrap().unwrap().vault, opened.vault);

        inboxes[1].changes();
        registry
            .write("main", vec![put("a", "two", Some(1))])
            .unwrap();
        assert_eq!(
            inboxes[1].changes(),
            [Change::Session {
                id: "a".into(),
                revision: 2,
                row: Some(SessionData {
                    position: 0,
                    data: "two".into()
                })
            }]
        );
        // The writer isn't told about its own write.
        assert!(inboxes[0].changes().is_empty());

        // A write based on what the other window last saw is refused.
        let refused = registry
            .write("window-1", vec![put("a", "stale", Some(1))])
            .unwrap();
        assert_eq!(refused.conflicts.len(), 1);
        assert!(inboxes[0].changes().is_empty());
    }

    #[test]
    fn closes_a_workspace_when_the_last_window_lets_it_go() {
        let path = temp_path("close");
        let (mut registry, _inboxes) = registry(&["main", "window-1"]);
        registry
            .adopt("main", Vault::create(&path, "pw").unwrap())
            .unwrap();
        registry.attach("window-1", &path).unwrap().unwrap();
        assert_eq!(registry.others("window-2")[0].windows, 2);

        registry.detach("main").unwrap();
        assert!(registry.is_open(&path));
        assert!(registry.resume("main").unwrap().is_none());

        registry.forget("window-1").unwrap();
        assert!(!registry.is_open(&path));
        // Closed for real: the file can be opened again.
        Vault::open(&path, "pw").unwrap();
    }

    #[test]
    fn copies_sessions_into_a_workspace_shown_elsewhere() {
        let from = temp_path("copy-a");
        let to = temp_path("copy-b");
        let (mut registry, inboxes) = registry(&["main", "window-1"]);
        registry
            .adopt("main", Vault::create(&from, "pw").unwrap())
            .unwrap();
        registry
            .adopt("window-1", Vault::create(&to, "pw").unwrap())
            .unwrap();
        registry
            .write(
                "main",
                vec![
                    put("a", "{}", None),
                    Op::PutRun {
                        id: "r".into(),
                        session_id: "a".into(),
                        started_at: 1,
                        summary: "{}".into(),
                        data: "{}".into(),
                    },
                ],
            )
            .unwrap();
        let others = registry.others("main");
        assert_eq!(others.len(), 1);
        assert_eq!(others[0].name, "work.aivault");

        registry
            .copy_sessions(
                "main",
                &to,
                vec![SessionCopy {
                    from: "a".into(),
                    id: "b".into(),
                    data: "{\"copy\":true}".into(),
                }],
            )
            .unwrap();
        let heard = inboxes[1].changes();
        assert!(matches!(&heard[..], [Change::Session { id, row: Some(_), .. }] if id == "b"));
        assert_eq!(
            registry
                .with("window-1", |vault| vault.runs("b"))
                .unwrap()
                .len(),
            1
        );
        // Copying into the workspace the sessions are in is refused.
        assert!(
            registry
                .copy_sessions(
                    "main",
                    &from,
                    vec![SessionCopy {
                        from: "a".into(),
                        id: "c".into(),
                        data: "{}".into()
                    }]
                )
                .is_err()
        );
    }

    #[test]
    fn writes_meta_into_a_workspace_shown_elsewhere_based_on_its_revision() {
        let from = temp_path("meta-a");
        let to = temp_path("meta-b");
        let (mut registry, inboxes) = registry(&["main", "window-1"]);
        registry
            .adopt("main", Vault::create(&from, "pw").unwrap())
            .unwrap();
        registry
            .adopt("window-1", Vault::create(&to, "pw").unwrap())
            .unwrap();
        assert_eq!(registry.peek_meta(&to, "sidebars").unwrap(), (None, 0));
        let op = |value: &str, base| Op::PutMeta {
            key: "sidebars".into(),
            value: value.into(),
            base: Some(base),
        };
        let written = registry.write_to("main", &to, vec![op("one", 0)]).unwrap();
        assert!(written.conflicts.is_empty());
        assert_eq!(inboxes[1].changes().len(), 1);
        assert_eq!(
            registry.peek_meta(&to, "sidebars").unwrap(),
            (Some("one".into()), 1)
        );
        let stale = registry.write_to("main", &to, vec![op("two", 0)]).unwrap();
        assert_eq!(stale.conflicts.len(), 1);
    }

    #[test]
    fn switching_a_window_to_another_workspace_lets_the_first_go() {
        let first = temp_path("switch-a");
        let second = temp_path("switch-b");
        let (mut registry, _inboxes) = registry(&["main"]);
        registry
            .adopt("main", Vault::create(&first, "pw").unwrap())
            .unwrap();
        registry
            .adopt("main", Vault::create(&second, "pw").unwrap())
            .unwrap();
        assert!(!registry.is_open(&first));
        assert_eq!(
            registry.resume("main").unwrap().unwrap().path,
            second.clone()
        );
        registry.close_all();
        assert!(!registry.is_open(&second));
    }
}
