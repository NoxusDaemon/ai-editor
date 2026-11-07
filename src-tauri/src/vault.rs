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
//! The file is opened in exclusive locking mode, so a second window or app
//! can't open the same workspace and overwrite it.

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
    pub sessions: Vec<SessionRow>,
    pub memories: Vec<MemoryRow>,
}

/// One change, applied with the others of its batch in a single transaction.
#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Op {
    PutMeta {
        key: String,
        value: String,
    },
    DeleteMeta {
        key: String,
    },
    PutSession {
        id: String,
        position: i64,
        data: String,
    },
    /// Also deletes the session's runs and memories.
    DeleteSession {
        id: String,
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
        Ok(Self {
            conn,
            path: path.to_owned(),
        })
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
        let vault = Self {
            conn,
            path: path.to_owned(),
        };
        let contents = vault.contents()?;
        Ok((vault, contents))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Everything the app shows: meta, sessions and memories (not runs, which load on demand).
    pub fn contents(&self) -> Result<Contents> {
        let meta = self
            .conn
            .prepare("SELECT key, value FROM meta")?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let sessions = self
            .conn
            .prepare("SELECT id, position, data FROM sessions ORDER BY position, id")?
            .query_map([], |row| {
                Ok(SessionRow {
                    id: row.get(0)?,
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
            sessions,
            memories,
        })
    }

    /// Applies a batch of changes in one transaction: all of them or none.
    pub fn write(&mut self, ops: Vec<Op>) -> Result<()> {
        let tx = self.conn.transaction()?;
        for op in ops {
            match op {
                Op::PutMeta { key, value } => {
                    tx.execute(
                        "INSERT OR REPLACE INTO meta (key, value) VALUES (?1, ?2)",
                        params![key, value],
                    )?;
                }
                Op::DeleteMeta { key } => {
                    tx.execute("DELETE FROM meta WHERE key = ?1", params![key])?;
                }
                Op::PutSession { id, position, data } => {
                    tx.execute(
                        "INSERT OR REPLACE INTO sessions (id, position, data) VALUES (?1, ?2, ?3)",
                        params![id, position, data],
                    )?;
                }
                Op::DeleteSession { id } => {
                    tx.execute("DELETE FROM sessions WHERE id = ?1", params![id])?;
                    tx.execute("DELETE FROM runs WHERE session_id = ?1", params![id])?;
                    tx.execute("DELETE FROM memories WHERE session_id = ?1", params![id])?;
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
                }
                Op::DeleteRun { id } => {
                    tx.execute("DELETE FROM runs WHERE id = ?1", params![id])?;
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
        Ok(())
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
            .write(vec![Op::DeleteSession { id: "a".into() }])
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
