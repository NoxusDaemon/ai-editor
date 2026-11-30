//! The workspace vault: one SQLCipher database per workspace, chosen by the
//! user every time the app starts (nothing remembers where it is).
//!
//! The whole file is encrypted, including the schema and page structure, with
//! SQLCipher 4 defaults: AES-256-CBC with an HMAC-SHA512 per page, keyed by
//! PBKDF2-HMAC-SHA512 (256,000 iterations) of the password.
//!
//! The app writes every change as it happens, each batch in one transaction,
//! so there is no "save" and nothing is lost if it crashes. Rows hold JSON the
//! frontend validates when it reads them back; this module only stores them.
//!
//! The file is opened in exclusive locking mode, so no other program (or
//! another copy of the app) can open the same workspace and overwrite it.
//! Windows of this app share one connection to it (`workspaces.rs`).
//!
//! Each session and meta row has a revision, kept in memory while the file is
//! open. A write can name the revision it was based on; if another window has
//! changed the row since, nothing in the batch is written and the caller gets
//! the row as it is now, to merge with its own changes and try again. Every
//! write reports what it changed, for the other windows showing the workspace.

use std::collections::HashMap;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use rusqlite::{Connection, ErrorCode, OpenFlags, OptionalExtension, params};
use serde::{Deserialize, Serialize};

/// Marks the database as an AI Editor workspace ("AIED").
const APPLICATION_ID: i64 = 0x4149_4544;
/// Bumped with a migration in `migrate` whenever the tables change.
pub const SCHEMA_VERSION: i64 = 1;

const SCHEMA_V1: &str = "
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    position INTEGER NOT NULL,
    data TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    summary TEXT NOT NULL,
    data TEXT NOT NULL
);
CREATE INDEX runs_by_session ON runs (session_id, started_at);
CREATE TABLE memories (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    data TEXT NOT NULL
);
CREATE INDEX memories_by_node ON memories (session_id, node_id, position);
";

#[derive(Debug)]
pub enum VaultError {
    /// The password is wrong, or the file isn't an encrypted database at all.
    WrongPassword,
    /// Another window or program has the workspace open.
    Locked,
    NotAWorkspace,
    NewerVersion(i64),
    Sqlite(rusqlite::Error),
    Io(io::Error),
}

impl std::fmt::Display for VaultError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::WrongPassword => write!(
                f,
                "Incorrect password, or this file is not an AI Editor workspace."
            ),
            Self::Locked => write!(f, "This workspace is open in another window or program."),
            Self::NotAWorkspace => write!(f, "This file is not an AI Editor workspace."),
            Self::NewerVersion(version) => {
                write!(
                    f,
                    "This workspace was made by a newer version of AI Editor (schema v{version})."
                )
            }
            Self::Sqlite(error) => write!(f, "Database error: {error}"),
            Self::Io(error) => write!(f, "{error}"),
        }
    }
}

impl From<rusqlite::Error> for VaultError {
    fn from(error: rusqlite::Error) -> Self {
        match error.sqlite_error_code() {
            Some(ErrorCode::NotADatabase) => Self::WrongPassword,
            Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => Self::Locked,
            _ => Self::Sqlite(error),
        }
    }
}

impl From<io::Error> for VaultError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

pub type Result<T> = std::result::Result<T, VaultError>;

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionRow {
    pub id: String,
    pub position: i64,
    pub data: String,
    pub revision: u64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRow {
    pub id: String,
    pub session_id: String,
    pub node_id: String,
    pub position: i64,
    pub data: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RunSummary {
    pub id: String,
    pub session_id: String,
    pub started_at: i64,
    pub summary: String,
}

/// Everything the editor loads when a workspace opens. Runs are fetched on demand.
#[derive(Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Contents {
    pub meta: HashMap<String, String>,
    /// Each meta row's revision; rows not listed are at 0.
    pub meta_revisions: HashMap<String, u64>,
    pub sessions: Vec<SessionRow>,
    pub memories: Vec<MemoryRow>,
}

/// One change, applied with the others of its batch in a single transaction.
#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Op {
    /// `base`, where an op takes it: the revision of the row the change was
    /// based on. If the row has another one now, the batch is refused (`Written`).
    PutMeta {
        key: String,
        value: String,
        #[serde(default)]
        base: Option<u64>,
    },
    DeleteMeta {
        key: String,
        #[serde(default)]
        base: Option<u64>,
    },
    PutSession {
        id: String,
        position: i64,
        data: String,
        #[serde(default)]
        base: Option<u64>,
    },
    /// Also deletes the session's runs and memories.
    DeleteSession {
        id: String,
        #[serde(default)]
        base: Option<u64>,
    },
    PutRun {
        id: String,
        session_id: String,
        started_at: i64,
        summary: String,
        data: String,
    },
    DeleteRun {
        id: String,
    },
    PutMemory {
        id: String,
        session_id: String,
        node_id: String,
        position: i64,
        data: String,
    },
    DeleteMemory {
        id: String,
    },
}

/// A session row's contents.
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionData {
    pub position: i64,
    pub data: String,
}

/// A row as it is after a write, for the other windows showing the workspace
/// (or, for a write that was refused, as another window left it).
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Change {
    /// `row` is `None` once the session is deleted.
    Session {
        id: String,
        revision: u64,
        row: Option<SessionData>,
    },
    /// `value` is `None` once the row is deleted.
    Meta {
        key: String,
        revision: u64,
        value: Option<String>,
    },
    /// A run of this session was saved or deleted.
    Runs { session_id: String },
}

/// What a batch did.
#[derive(Debug, Serialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Written {
    /// The workspace's revision after the batch, which every row it wrote now has.
    pub revision: u64,
    /// Rows changed since the revision the batch was based on, as they are now.
    /// When there are any, nothing was written.
    pub conflicts: Vec<Change>,
    /// What changed, for the other windows.
    #[serde(skip)]
    pub changes: Vec<Change>,
}

/// A session to add to a workspace as a copy of one in another (`Vault::add_sessions`).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCopy {
    /// The session copied, in the workspace it comes from.
    pub from: String,
    /// The copy's id.
    pub id: String,
    /// The copy, as JSON.
    pub data: String,
}

/// The rows a session owns besides its own (saved runs and memories), read to copy them.
#[derive(Debug, Default)]
pub struct Owned {
    /// Started at, summary, data.
    runs: Vec<(i64, String, String)>,
    /// Node id, position, data.
    memories: Vec<(String, i64, String)>,
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
enum RowKey {
    Session(String),
    Meta(String),
}

/// What a file looks like, from its first bytes, so the app can tell a vault
/// from an exported workspace before asking for a password.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FileKind {
    /// JSON text: an exported workspace.
    Json,
    /// An `.aienc` envelope: an exported encrypted workspace.
    Envelope,
    /// An unencrypted SQLite database: not something this app makes.
    PlainSqlite,
    /// Anything else, which could be a vault (indistinguishable from random bytes).
    Other,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    pub kind: FileKind,
    pub size: u64,
}

pub fn probe(path: &Path) -> Result<Probe> {
    let mut file = fs::File::open(path)?;
    let size = file.metadata()?.len();
    let mut head = [0u8; 16];
    let mut read = 0;
    while read < head.len() {
        match file.read(&mut head[read..])? {
            0 => break,
            n => read += n,
        }
    }
    let head = &head[..read];
    let text = head.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(head);
    let first = text.iter().find(|byte| !byte.is_ascii_whitespace());
    let kind = if head.starts_with(b"AIEDITOR") {
        FileKind::Envelope
    } else if head.starts_with(b"SQLite format 3\0") {
        FileKind::PlainSqlite
    } else if matches!(first, Some(b'{' | b'[')) {
        FileKind::Json
    } else {
        FileKind::Other
    };
    Ok(Probe { kind, size })
}

pub struct Vault {
    conn: Connection,
    path: PathBuf,
    /// Bumped by every batch written; each row remembers the batch that last wrote it.
    revision: u64,
    revisions: HashMap<RowKey, u64>,
}

/// The files SQLite keeps next to a database while it is open.
fn sidecars(path: &Path) -> [PathBuf; 3] {
    ["-wal", "-shm", "-journal"].map(|suffix| {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        PathBuf::from(name)
    })
}

fn remove_if_present(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

fn runs_changed(changes: &mut Vec<Change>, session_id: String) {
    let change = Change::Runs { session_id };
    if !changes.contains(&change) {
        changes.push(change);
    }
}

/// A fresh id for a copied row.
fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// Unlocks the connection. Must come before anything else touches the file.
fn key(conn: &Connection, password: &str) -> Result<()> {
    conn.pragma_update(None, "key", password)?;
    Ok(())
}

/// Fails with `WrongPassword` unless the key decrypts the file.
fn verify(conn: &Connection) -> Result<()> {
    conn.query_row("SELECT count(*) FROM sqlite_master", [], |row| {
        row.get::<_, i64>(0)
    })?;
    Ok(())
}

/// Exclusive locking keeps other processes out; WAL with full sync makes every
/// committed batch survive a crash or power cut.
fn configure(conn: &Connection) -> Result<()> {
    conn.pragma_update(None, "locking_mode", "EXCLUSIVE")?;
    conn.pragma_update_and_check(None, "journal_mode", "WAL", |_| Ok(()))?;
    conn.pragma_update(None, "synchronous", "FULL")?;
    conn.pragma_update(None, "foreign_keys", true)?;
    // Take the lock now rather than on the first write.
    conn.execute_batch("BEGIN IMMEDIATE; COMMIT;")?;
    Ok(())
}

fn migrate(conn: &mut Connection) -> Result<()> {
    let version: i64 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    let application: i64 = conn.pragma_query_value(None, "application_id", |row| row.get(0))?;
    if version == 0 {
        let tables: i64 =
            conn.query_row("SELECT count(*) FROM sqlite_master", [], |row| row.get(0))?;
        if tables > 0 || application != 0 {
            return Err(VaultError::NotAWorkspace);
        }
    } else if application != APPLICATION_ID {
        return Err(VaultError::NotAWorkspace);
    }
    if version > SCHEMA_VERSION {
        return Err(VaultError::NewerVersion(version));
    }
    if version < 1 {
        let tx = conn.transaction()?;
        tx.execute_batch(SCHEMA_V1)?;
        tx.pragma_update(None, "application_id", APPLICATION_ID)?;
        tx.pragma_update(None, "user_version", 1)?;
        tx.commit()?;
    }
    Ok(())
}

impl Vault {
    /// Makes a new, empty workspace at `path`, replacing any file already
    /// there (the save dialog has asked the user).
    pub fn create(path: &Path, password: &str) -> Result<Self> {
        remove_if_present(path)?;
        for sidecar in sidecars(path) {
            remove_if_present(&sidecar)?;
        }
        let mut conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )?;
        key(&conn, password)?;
        configure(&conn)?;
        migrate(&mut conn)?;
        Ok(Self::wrap(conn, path))
    }

    pub fn open(path: &Path, password: &str) -> Result<(Self, Contents)> {
        if !path.is_file() {
            return Err(VaultError::Io(io::Error::new(
                io::ErrorKind::NotFound,
                format!("{} does not exist.", path.display()),
            )));
        }
        // No CREATE flag: a missing file is an error, not a new database.
        let mut conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        key(&conn, password)?;
        verify(&conn)?;
        configure(&conn)?;
        migrate(&mut conn)?;
        let vault = Self::wrap(conn, path);
        let contents = vault.contents()?;
        Ok((vault, contents))
    }

    fn wrap(conn: Connection, path: &Path) -> Self {
        Self {
            conn,
            path: path.to_owned(),
            revision: 0,
            revisions: HashMap::new(),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn revision_of(&self, key: &RowKey) -> u64 {
        self.revisions.get(key).copied().unwrap_or(0)
    }

    fn meta(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row("SELECT value FROM meta WHERE key = ?1", params![key], |row| {
                row.get(0)
            })
            .optional()?)
    }

    /// A meta row and its revision, e.g. to change it in a workspace another window shows.
    pub fn peek_meta(&self, key: &str) -> Result<(Option<String>, u64)> {
        Ok((self.meta(key)?, self.revision_of(&RowKey::Meta(key.into()))))
    }

    /// A row as it is now.
    fn current(&self, key: &RowKey) -> Result<Change> {
        let revision = self.revision_of(key);
        Ok(match key {
            RowKey::Session(id) => Change::Session {
                id: id.clone(),
                revision,
                row: self
                    .conn
                    .query_row(
                        "SELECT position, data FROM sessions WHERE id = ?1",
                        params![id],
                        |row| {
                            Ok(SessionData {
                                position: row.get(0)?,
                                data: row.get(1)?,
                            })
                        },
                    )
                    .optional()?,
            },
            RowKey::Meta(key) => Change::Meta {
                key: key.clone(),
                revision,
                value: self.meta(key)?,
            },
        })
    }

    /// Everything the app shows: meta, sessions and memories (not runs, which load on demand).
    pub fn contents(&self) -> Result<Contents> {
        let meta: HashMap<String, String> = self
            .conn
            .prepare("SELECT key, value FROM meta")?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let meta_revisions = meta
            .keys()
            .map(|key| (key.clone(), self.revision_of(&RowKey::Meta(key.clone()))))
            .filter(|(_, revision)| *revision > 0)
            .collect();
        let sessions = self
            .conn
            .prepare("SELECT id, position, data FROM sessions ORDER BY position, id")?
            .query_map([], |row| {
                let id: String = row.get(0)?;
                Ok(SessionRow {
                    revision: self.revision_of(&RowKey::Session(id.clone())),
                    id,
                    position: row.get(1)?,
                    data: row.get(2)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        let memories = self
            .conn
            .prepare("SELECT id, session_id, node_id, position, data FROM memories ORDER BY session_id, node_id, position, id")?
            .query_map([], |row| {
                Ok(MemoryRow {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    node_id: row.get(2)?,
                    position: row.get(3)?,
                    data: row.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Contents {
            meta,
            meta_revisions,
            sessions,
            memories,
        })
    }

    /// Rows the batch is based on an older revision of, as they are now.
    fn conflicts(&self, ops: &[Op]) -> Result<Vec<Change>> {
        let mut seen = Vec::new();
        let mut conflicts = Vec::new();
        for op in ops {
            let (key, base) = match op {
                Op::PutMeta { key, base, .. } | Op::DeleteMeta { key, base } => {
                    (RowKey::Meta(key.clone()), *base)
                }
                Op::PutSession { id, base, .. } | Op::DeleteSession { id, base } => {
                    (RowKey::Session(id.clone()), *base)
                }
                _ => continue,
            };
            if let Some(base) = base
                && base != self.revision_of(&key)
                && !seen.contains(&key)
            {
                conflicts.push(self.current(&key)?);
                seen.push(key);
            }
        }
        Ok(conflicts)
    }

    /// Applies a batch of changes in one transaction: all of them or none.
    /// Nothing is written if a row changed since the revision an op was based on.
    pub fn write(&mut self, ops: Vec<Op>) -> Result<Written> {
        let conflicts = self.conflicts(&ops)?;
        if !conflicts.is_empty() {
            return Ok(Written {
                revision: self.revision,
                conflicts,
                changes: Vec::new(),
            });
        }
        let revision = self.revision + 1;
        let mut changes: Vec<Change> = Vec::new();
        let mut touched = Vec::new();
        let tx = self.conn.transaction()?;
        for op in ops {
            match op {
                Op::PutMeta { key, value, .. } => {
                    tx.execute(
                        "INSERT OR REPLACE INTO meta (key, value) VALUES (?1, ?2)",
                        params![key, value],
                    )?;
                    touched.push(RowKey::Meta(key.clone()));
                    changes.push(Change::Meta {
                        key,
                        revision,
                        value: Some(value),
                    });
                }
                Op::DeleteMeta { key, .. } => {
                    tx.execute("DELETE FROM meta WHERE key = ?1", params![key])?;
                    touched.push(RowKey::Meta(key.clone()));
                    changes.push(Change::Meta {
                        key,
                        revision,
                        value: None,
                    });
                }
                Op::PutSession {
                    id, position, data, ..
                } => {
                    tx.execute(
                        "INSERT OR REPLACE INTO sessions (id, position, data) VALUES (?1, ?2, ?3)",
                        params![id, position, data],
                    )?;
                    touched.push(RowKey::Session(id.clone()));
                    changes.push(Change::Session {
                        id,
                        revision,
                        row: Some(SessionData { position, data }),
                    });
                }
                Op::DeleteSession { id, .. } => {
                    tx.execute("DELETE FROM sessions WHERE id = ?1", params![id])?;
                    tx.execute("DELETE FROM runs WHERE session_id = ?1", params![id])?;
                    tx.execute("DELETE FROM memories WHERE session_id = ?1", params![id])?;
                    touched.push(RowKey::Session(id.clone()));
                    changes.push(Change::Session {
                        id,
                        revision,
                        row: None,
                    });
                }
                Op::PutRun {
                    id,
                    session_id,
                    started_at,
                    summary,
                    data,
                } => {
                    tx.execute(
                        "INSERT OR REPLACE INTO runs (id, session_id, started_at, summary, data) VALUES (?1, ?2, ?3, ?4, ?5)",
                        params![id, session_id, started_at, summary, data],
                    )?;
                    runs_changed(&mut changes, session_id);
                }
                Op::DeleteRun { id } => {
                    let session_id: Option<String> = tx
                        .query_row(
                            "SELECT session_id FROM runs WHERE id = ?1",
                            params![id],
                            |row| row.get(0),
                        )
                        .optional()?;
                    tx.execute("DELETE FROM runs WHERE id = ?1", params![id])?;
                    if let Some(session_id) = session_id {
                        runs_changed(&mut changes, session_id);
                    }
                }
                Op::PutMemory {
                    id,
                    session_id,
                    node_id,
                    position,
                    data,
                } => {
                    tx.execute(
                        "INSERT OR REPLACE INTO memories (id, session_id, node_id, position, data) VALUES (?1, ?2, ?3, ?4, ?5)",
                        params![id, session_id, node_id, position, data],
                    )?;
                }
                Op::DeleteMemory { id } => {
                    tx.execute("DELETE FROM memories WHERE id = ?1", params![id])?;
                }
            }
        }
        tx.commit()?;
        self.advance(revision, touched);
        Ok(Written {
            revision,
            conflicts: Vec::new(),
            changes,
        })
    }

    fn advance(&mut self, revision: u64, touched: Vec<RowKey>) {
        self.revision = revision;
        for key in touched {
            self.revisions.insert(key, revision);
        }
    }

    /// What a session owns besides its row, to copy it into another workspace.
    pub fn owned(&self, session_id: &str) -> Result<Owned> {
        let runs = self
            .conn
            .prepare("SELECT started_at, summary, data FROM runs WHERE session_id = ?1 ORDER BY started_at, id")?
            .query_map(params![session_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let memories = self
            .conn
            .prepare("SELECT node_id, position, data FROM memories WHERE session_id = ?1 ORDER BY node_id, position, id")?
            .query_map(params![session_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Owned { runs, memories })
    }

    /// Adds copies of sessions from another workspace after the sessions here,
    /// with the runs and memories they own (under new ids), in one transaction.
    pub fn add_sessions(&mut self, copies: Vec<(SessionCopy, Owned)>) -> Result<Written> {
        let revision = self.revision + 1;
        let mut changes = Vec::new();
        let mut touched = Vec::new();
        let tx = self.conn.transaction()?;
        let first_position: i64 = tx.query_row(
            "SELECT coalesce(max(position) + 1, 0) FROM sessions",
            [],
            |row| row.get(0),
        )?;
        for (position, (copy, owned)) in (first_position..).zip(copies) {
            // A plain INSERT: a copy never replaces a session that is already here.
            tx.execute(
                "INSERT INTO sessions (id, position, data) VALUES (?1, ?2, ?3)",
                params![copy.id, position, copy.data],
            )?;
            for (started_at, summary, data) in owned.runs {
                tx.execute(
                    "INSERT INTO runs (id, session_id, started_at, summary, data) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![new_id(), copy.id, started_at, summary, data],
                )?;
            }
            for (node_id, memory_position, data) in owned.memories {
                tx.execute(
                    "INSERT INTO memories (id, session_id, node_id, position, data) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![new_id(), copy.id, node_id, memory_position, data],
                )?;
            }
            touched.push(RowKey::Session(copy.id.clone()));
            changes.push(Change::Session {
                id: copy.id,
                revision,
                row: Some(SessionData {
                    position,
                    data: copy.data,
                }),
            });
        }
        tx.commit()?;
        self.advance(revision, touched);
        Ok(Written {
            revision,
            conflicts: Vec::new(),
            changes,
        })
    }

    /// A session's runs, newest first.
    pub fn runs(&self, session_id: &str) -> Result<Vec<RunSummary>> {
        let runs = self
            .conn
            .prepare("SELECT id, session_id, started_at, summary FROM runs WHERE session_id = ?1 ORDER BY started_at DESC, id")?
            .query_map(params![session_id], |row| {
                Ok(RunSummary { id: row.get(0)?, session_id: row.get(1)?, started_at: row.get(2)?, summary: row.get(3)? })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(runs)
    }

    pub fn run(&self, id: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row("SELECT data FROM runs WHERE id = ?1", params![id], |row| {
                row.get(0)
            })
            .optional()?)
    }

    /// Re-encrypts the whole file with a new password.
    pub fn change_password(&mut self, password: &str) -> Result<()> {
        // SQLCipher rekeys page by page through the rollback journal, not the WAL.
        self.conn
            .pragma_update_and_check(None, "journal_mode", "DELETE", |_| Ok(()))?;
        let rekeyed = self.conn.pragma_update(None, "rekey", password);
        self.conn
            .pragma_update_and_check(None, "journal_mode", "WAL", |_| Ok(()))?;
        rekeyed?;
        Ok(())
    }

    /// Checkpoints the WAL into the file and closes it.
    pub fn close(self) -> Result<()> {
        self.conn
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        self.conn
            .close()
            .map_err(|(_, error)| VaultError::from(error))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("ai-editor-vault-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir.join("work.aivault")
    }

    fn session(id: &str, position: i64, data: &str) -> Op {
        Op::PutSession {
            id: id.into(),
            position,
            data: data.into(),
            base: None,
        }
    }

    #[test]
    fn round_trips_and_encrypts_everything() {
        let path = temp_path("roundtrip");
        let mut vault = Vault::create(&path, "correct horse").unwrap();
        vault
            .write(vec![
                session("b", 1, r#"{"title":"secret plans"}"#),
                session("a", 0, "{}"),
                Op::PutMeta {
                    key: "activeId".into(),
                    value: "b".into(),
                    base: None,
                },
            ])
            .unwrap();
        vault.close().unwrap();

        let bytes = fs::read(&path).unwrap();
        assert!(!bytes.starts_with(b"SQLite format 3"));
        assert!(!bytes.windows(12).any(|w| w == b"secret plans"));
        assert_eq!(probe(&path).unwrap().kind, FileKind::Other);

        let (_vault, contents) = Vault::open(&path, "correct horse").unwrap();
        assert_eq!(
            contents
                .sessions
                .iter()
                .map(|s| s.id.as_str())
                .collect::<Vec<_>>(),
            ["a", "b"]
        );
        assert_eq!(contents.meta["activeId"], "b");
    }

    fn based(op: Op, revision: u64) -> Op {
        match op {
            Op::PutSession {
                id, position, data, ..
            } => Op::PutSession {
                id,
                position,
                data,
                base: Some(revision),
            },
            Op::PutMeta { key, value, .. } => Op::PutMeta {
                key,
                value,
                base: Some(revision),
            },
            other => other,
        }
    }

    #[test]
    fn refuses_a_batch_based_on_a_row_that_changed_since() {
        let path = temp_path("conflict");
        let mut vault = Vault::create(&path, "pw").unwrap();
        // Rows not written since the workspace opened are at revision 0.
        let first = vault
            .write(vec![based(session("a", 0, "one"), 0), session("b", 1, "b")])
            .unwrap();
        assert_eq!(first.revision, 1);
        assert!(first.conflicts.is_empty());
        assert_eq!(
            first.changes[0],
            Change::Session {
                id: "a".into(),
                revision: 1,
                row: Some(SessionData {
                    position: 0,
                    data: "one".into()
                })
            }
        );

        // Another window, still at revision 0 for "a", writes it and "b": nothing is written.
        let refused = vault
            .write(vec![
                based(session("b", 1, "b2"), 1),
                based(session("a", 0, "two"), 0),
            ])
            .unwrap();
        assert_eq!(refused.revision, 1);
        assert!(refused.changes.is_empty());
        assert_eq!(
            refused.conflicts,
            [Change::Session {
                id: "a".into(),
                revision: 1,
                row: Some(SessionData {
                    position: 0,
                    data: "one".into()
                })
            }]
        );
        let contents = vault.contents().unwrap();
        assert_eq!(
            contents
                .sessions
                .iter()
                .map(|s| (s.data.as_str(), s.revision))
                .collect::<Vec<_>>(),
            [("one", 1), ("b", 1)]
        );

        // Based on the revision it now knows, it goes through.
        let merged = vault
            .write(vec![based(session("a", 0, "one and two"), 1)])
            .unwrap();
        assert_eq!(merged.revision, 2);
        assert!(merged.conflicts.is_empty());
    }

    #[test]
    fn a_deleted_row_keeps_its_revision() {
        let path = temp_path("tombstone");
        let mut vault = Vault::create(&path, "pw").unwrap();
        vault.write(vec![session("a", 0, "{}")]).unwrap();
        let deleted = vault
            .write(vec![Op::DeleteSession {
                id: "a".into(),
                base: Some(1),
            }])
            .unwrap();
        assert_eq!(
            deleted.changes,
            [Change::Session {
                id: "a".into(),
                revision: 2,
                row: None
            }]
        );
        // An edit made before the deletion doesn't bring it back unnoticed.
        let late = vault.write(vec![based(session("a", 0, "edited"), 1)]).unwrap();
        assert_eq!(
            late.conflicts,
            [Change::Session {
                id: "a".into(),
                revision: 2,
                row: None
            }]
        );
        assert!(vault.contents().unwrap().sessions.is_empty());
    }

    #[test]
    fn reports_meta_and_run_changes() {
        let path = temp_path("changes");
        let mut vault = Vault::create(&path, "pw").unwrap();
        let written = vault
            .write(vec![
                based(
                    Op::PutMeta {
                        key: "sidebars".into(),
                        value: "{}".into(),
                        base: None,
                    },
                    0,
                ),
                Op::PutRun {
                    id: "r1".into(),
                    session_id: "s".into(),
                    started_at: 1,
                    summary: "{}".into(),
                    data: "{}".into(),
                },
                Op::PutRun {
                    id: "r2".into(),
                    session_id: "s".into(),
                    started_at: 2,
                    summary: "{}".into(),
                    data: "{}".into(),
                },
            ])
            .unwrap();
        assert_eq!(
            written.changes,
            [
                Change::Meta {
                    key: "sidebars".into(),
                    revision: 1,
                    value: Some("{}".into())
                },
                Change::Runs {
                    session_id: "s".into()
                }
            ]
        );
        assert_eq!(vault.peek_meta("sidebars").unwrap(), (Some("{}".into()), 1));
        assert_eq!(vault.peek_meta("missing").unwrap(), (None, 0));
        assert_eq!(vault.contents().unwrap().meta_revisions["sidebars"], 1);
        let deleted = vault
            .write(vec![Op::DeleteRun { id: "r1".into() }])
            .unwrap();
        assert_eq!(
            deleted.changes,
            [Change::Runs {
                session_id: "s".into()
            }]
        );
    }

    #[test]
    fn copies_sessions_with_their_runs_and_memories_into_another_workspace() {
        let mut source = Vault::create(&temp_path("copy-from"), "pw").unwrap();
        source
            .write(vec![
                session("a", 0, r#"{"id":"a"}"#),
                Op::PutRun {
                    id: "r1".into(),
                    session_id: "a".into(),
                    started_at: 5,
                    summary: "sum".into(),
                    data: "run".into(),
                },
                Op::PutMemory {
                    id: "m1".into(),
                    session_id: "a".into(),
                    node_id: "n".into(),
                    position: 0,
                    data: "memory".into(),
                },
            ])
            .unwrap();
        let mut target = Vault::create(&temp_path("copy-to"), "other").unwrap();
        target.write(vec![session("x", 0, "{}")]).unwrap();

        let owned = source.owned("a").unwrap();
        let written = target
            .add_sessions(vec![(
                SessionCopy {
                    from: "a".into(),
                    id: "b".into(),
                    data: r#"{"id":"b"}"#.into(),
                },
                owned,
            )])
            .unwrap();
        assert_eq!(
            written.changes,
            [Change::Session {
                id: "b".into(),
                revision: 2,
                row: Some(SessionData {
                    position: 1,
                    data: r#"{"id":"b"}"#.into()
                })
            }]
        );

        let runs = target.runs("b").unwrap();
        assert_eq!(runs.len(), 1);
        assert_ne!(runs[0].id, "r1");
        assert_eq!((runs[0].started_at, runs[0].summary.as_str()), (5, "sum"));
        assert_eq!(target.run(&runs[0].id).unwrap().as_deref(), Some("run"));
        let contents = target.contents().unwrap();
        assert_eq!(
            contents
                .sessions
                .iter()
                .map(|s| (s.id.as_str(), s.revision))
                .collect::<Vec<_>>(),
            [("x", 1), ("b", 2)]
        );
        assert_eq!(contents.memories.len(), 1);
        assert_eq!(
            (
                contents.memories[0].session_id.as_str(),
                contents.memories[0].data.as_str()
            ),
            ("b", "memory")
        );
        assert_ne!(contents.memories[0].id, "m1");
        // The original is untouched.
        assert_eq!(source.runs("a").unwrap()[0].id, "r1");

        // A copy never replaces a session already there.
        let clash = target.add_sessions(vec![(
            SessionCopy {
                from: "a".into(),
                id: "x".into(),
                data: "{}".into(),
            },
            Owned::default(),
        )]);
        assert!(clash.is_err());
        assert_eq!(target.contents().unwrap().sessions.len(), 2);
    }

    #[test]
    fn rejects_a_wrong_password() {
        let path = temp_path("wrong");
        Vault::create(&path, "right").unwrap().close().unwrap();
        assert!(matches!(
            Vault::open(&path, "wrong"),
            Err(VaultError::WrongPassword)
        ));
        assert!(Vault::open(&path, "right").is_ok());
    }

    #[test]
    fn keeps_a_second_connection_out() {
        let path = temp_path("locked");
        let _first = Vault::create(&path, "pw").unwrap();
        assert!(matches!(Vault::open(&path, "pw"), Err(VaultError::Locked)));
    }

    #[test]
    fn a_failed_batch_changes_nothing() {
        let path = temp_path("atomic");
        let mut vault = Vault::create(&path, "pw").unwrap();
        vault.write(vec![session("a", 0, "old")]).unwrap();
        // NOT NULL constraint: data can't be null, so smuggle a failure through raw SQL instead.
        vault
            .conn
            .execute_batch(
                "CREATE TRIGGER fail BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT, 'no'); END;",
            )
            .unwrap();
        let result = vault.write(vec![
            session("a", 0, "new"),
            Op::PutMeta {
                key: "k".into(),
                value: "v".into(),
                base: None,
            },
        ]);
        assert!(result.is_err());
        vault.close().unwrap();
        let (_vault, contents) = Vault::open(&path, "pw").unwrap();
        assert_eq!(contents.sessions[0].data, "old");
    }

    #[test]
    fn deleting_a_session_deletes_its_runs_and_memories() {
        let path = temp_path("cascade");
        let mut vault = Vault::create(&path, "pw").unwrap();
        vault
            .write(vec![
                session("a", 0, "{}"),
                session("b", 1, "{}"),
                Op::PutRun {
                    id: "r1".into(),
                    session_id: "a".into(),
                    started_at: 1,
                    summary: "{}".into(),
                    data: "{}".into(),
                },
                Op::PutRun {
                    id: "r2".into(),
                    session_id: "b".into(),
                    started_at: 2,
                    summary: "{}".into(),
                    data: "{}".into(),
                },
                Op::PutMemory {
                    id: "m1".into(),
                    session_id: "a".into(),
                    node_id: "n".into(),
                    position: 0,
                    data: "{}".into(),
                },
            ])
            .unwrap();
        vault
            .write(vec![Op::DeleteSession {
                id: "a".into(),
                base: None,
            }])
            .unwrap();
        assert!(vault.runs("a").unwrap().is_empty());
        assert_eq!(vault.runs("b").unwrap().len(), 1);
        assert_eq!(vault.run("r2").unwrap().as_deref(), Some("{}"));
        assert_eq!(vault.run("r1").unwrap(), None);
        vault.close().unwrap();
        let (_vault, contents) = Vault::open(&path, "pw").unwrap();
        assert!(contents.memories.is_empty());
    }

    #[test]
    fn lists_runs_newest_first() {
        let path = temp_path("runs");
        let mut vault = Vault::create(&path, "pw").unwrap();
        let run = |id: &str, at| Op::PutRun {
            id: id.into(),
            session_id: "s".into(),
            started_at: at,
            summary: id.into(),
            data: "{}".into(),
        };
        vault
            .write(vec![run("old", 1), run("new", 3), run("mid", 2)])
            .unwrap();
        let ids: Vec<_> = vault.runs("s").unwrap().into_iter().map(|r| r.id).collect();
        assert_eq!(ids, ["new", "mid", "old"]);
    }

    #[test]
    fn changes_the_password() {
        let path = temp_path("rekey");
        let mut vault = Vault::create(&path, "old").unwrap();
        vault.write(vec![session("a", 0, "kept")]).unwrap();
        vault.change_password("new").unwrap();
        vault.write(vec![session("b", 1, "after")]).unwrap();
        vault.close().unwrap();
        assert!(matches!(
            Vault::open(&path, "old"),
            Err(VaultError::WrongPassword)
        ));
        let (_vault, contents) = Vault::open(&path, "new").unwrap();
        assert_eq!(contents.sessions.len(), 2);
    }

    #[test]
    fn create_replaces_an_existing_file() {
        let path = temp_path("replace");
        fs::write(&path, b"{\"not\": \"a vault\"}").unwrap();
        Vault::create(&path, "pw").unwrap().close().unwrap();
        let (_vault, contents) = Vault::open(&path, "pw").unwrap();
        assert!(contents.sessions.is_empty());
    }

    #[test]
    fn refuses_other_databases() {
        let path = temp_path("foreign");
        {
            let conn = Connection::open(&path).unwrap();
            conn.pragma_update(None, "key", "pw").unwrap();
            conn.execute_batch("CREATE TABLE other (x);").unwrap();
        }
        assert!(matches!(
            Vault::open(&path, "pw"),
            Err(VaultError::NotAWorkspace)
        ));
    }

    #[test]
    fn probes_file_kinds() {
        let path = temp_path("probe");
        fs::write(&path, b"\xEF\xBB\xBF  {\"format\": \"ai-editor\"}").unwrap();
        assert_eq!(probe(&path).unwrap().kind, FileKind::Json);
        fs::write(&path, b"AIEDITOR\x01rest").unwrap();
        assert_eq!(probe(&path).unwrap().kind, FileKind::Envelope);
        fs::write(&path, b"SQLite format 3\0more").unwrap();
        assert_eq!(probe(&path).unwrap().kind, FileKind::PlainSqlite);
        fs::write(&path, b"").unwrap();
        assert_eq!(probe(&path).unwrap().kind, FileKind::Other);
    }
}
