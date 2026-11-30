/**
 * The workspace database: an encrypted SQLCipher file the app writes every
 * change into as it happens. Reached through the app's typed `vault_*`
 * commands (`src-tauri/src/lib.rs`), only at paths picked in a dialog or
 * dropped on a window during this launch.
 *
 * Every app window runs in one process, which opens each workspace file once.
 * Windows showing the same workspace share it: each hears what the others
 * write (`watch`), and a write based on a row another window has changed
 * since is refused, with the row as it is now, to merge and write again.
 */
import { Channel, invoke } from '@tauri-apps/api/core'

export interface SessionRow {
  id: string
  position: number
  /** JSON of the session. */
  data: string
  /** Which write last changed the row (0: none since the workspace opened). */
  revision?: number
}

export interface MemoryRow {
  id: string
  sessionId: string
  nodeId: string
  position: number
  data: string
}

export interface RunRow {
  id: string
  sessionId: string
  startedAt: number
  /** JSON of the run's summary, for listing without loading every step. */
  summary: string
}

export interface VaultContents {
  meta: Record<string, string>
  /** Revisions of meta rows; those not listed are at 0. */
  metaRevisions?: Record<string, number>
  sessions: SessionRow[]
  memories: MemoryRow[]
}

/** A workspace as a window shows it. */
export interface OpenedVault extends VaultContents {
  /** Tells this workspace's messages apart from those of one shown before. */
  vault: number
  path: string
}

/**
 * One change. A batch of them is applied in a single transaction. `base` is
 * the revision of the row the change was based on: if another window has
 * changed the row since, the batch is refused (see `WriteResult`).
 */
export type VaultOp
  = | { op: 'putMeta', key: string, value: string, base?: number }
    | { op: 'deleteMeta', key: string, base?: number }
    | { op: 'putSession', id: string, position: number, data: string, base?: number }
    /** Also deletes the session's runs and memories. */
    | { op: 'deleteSession', id: string, base?: number }
    | { op: 'putRun', id: string, sessionId: string, startedAt: number, summary: string, data: string }
    | { op: 'deleteRun', id: string }
    | { op: 'putMemory', id: string, sessionId: string, nodeId: string, position: number, data: string }
    | { op: 'deleteMemory', id: string }

/** A row as another window left it. */
export type VaultChange
  = | { kind: 'session', id: string, revision: number, row: { position: number, data: string } | null }
    | { kind: 'meta', key: string, revision: number, value: string | null }
    /** A run of this session was saved or deleted. */
    | { kind: 'runs', sessionId: string }

/** What a window hears from the app. */
export type VaultMessage
  = | { kind: 'changes', vault: number, changes: VaultChange[] }
    /** A workspace was opened or closed in some window. */
    | { kind: 'workspaces' }

export interface WriteResult {
  /** The revision every row the batch wrote now has. */
  revision: number
  /**
   * Rows changed since the revision the batch was based on, as they are now.
   * When there are any, nothing was written.
   */
  conflicts: VaultChange[]
}

/** A workspace open in another window. */
export interface OpenWorkspace {
  path: string
  name: string
  /** How many windows show it. */
  windows: number
}

/** A session added to another workspace as a copy, with its saved runs and memory. */
export interface SessionCopy {
  /** The session copied. */
  from: string
  /** The copy's id. */
  id: string
  /** JSON of the copy. */
  data: string
}

/** What a file looks like from its first bytes. */
export type FileKind = 'json' | 'envelope' | 'plainSqlite' | 'other'

export interface FileProbe {
  kind: FileKind
  size: number
}

export type VaultErrorKind = 'wrongPassword' | 'locked' | 'notAWorkspace' | 'newerVersion' | 'other'

export class VaultError extends Error {
  override name = 'VaultError'
  constructor(readonly kind: VaultErrorKind, message: string) {
    super(message)
  }
}

/** The workspace this window shows; the methods taking a `target` reach one another window shows. */
export interface Vault {
  /** Where this window hears about other windows' changes. Called once per page. */
  watch(listener: (message: VaultMessage) => void): Promise<void>
  /** What kind of file is at `path`, to tell a workspace from an exported session before asking for a password. */
  probe(path: string): Promise<FileProbe>
  /** Makes a new, empty workspace at `path` (replacing the file there) and shows it. Resolves to its `vault` number. */
  create(path: string, password: string): Promise<number>
  /**
   * Opens the workspace at `path` and shows it instead of the one shown before
   * (which closes unless another window shows it). If another window has it
   * open, it is shown without checking the password. Throws `VaultError` ('wrongPassword', 'locked', …).
   */
  open(path: string, password: string): Promise<OpenedVault>
  /** Shows the workspace at `path` if another window has it open (it is unlocked already), else `null`. */
  attach(path: string): Promise<OpenedVault | null>
  /**
   * The workspace this window showed before the page reloaded, if any: it stays
   * open and unlocked for the rest of the launch, so the page picks it up again.
   */
  resume(): Promise<OpenedVault | null>
  /** Stops showing the workspace; it closes once no window shows it. */
  close(): Promise<void>
  write(ops: VaultOp[]): Promise<WriteResult>
  /** A session's runs, newest first. */
  runs(sessionId: string): Promise<RunRow[]>
  run(id: string): Promise<string | null>
  changePassword(password: string): Promise<void>
  /** The workspaces open in other windows (not the one this window shows). */
  others(): Promise<OpenWorkspace[]>
  /** Adds copies of this workspace's sessions, with their runs and memory, after the sessions of `target`. */
  copySessions(target: string, copies: SessionCopy[]): Promise<void>
  /** A meta row of `target` and its revision. */
  peekMeta(target: string, key: string): Promise<{ value: string | null, revision: number }>
  /** Writes to `target`, like `write`. */
  writeTo(target: string, ops: VaultOp[]): Promise<WriteResult>
}

/** SQLCipher's page size: a vault's length is always a multiple of it. */
export const VAULT_PAGE_SIZE = 4096

interface CommandError {
  kind: VaultErrorKind
  message: string
}

const isCommandError = (error: unknown): error is CommandError =>
  typeof error === 'object' && error !== null && 'kind' in error && 'message' in error

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args)
  } catch (error) {
    if (isCommandError(error)) throw new VaultError(error.kind, error.message)
    throw new VaultError('other', error instanceof Error ? error.message : String(error))
  }
}

export function createTauriVault(): Vault {
  return {
    watch: (listener) => {
      const onMessage = new Channel<VaultMessage>()
      onMessage.onmessage = listener
      return call('vault_watch', { onMessage })
    },
    probe: path => call('vault_probe', { path }),
    create: (path, password) => call('vault_create', { path, password }),
    open: (path, password) => call('vault_open', { path, password }),
    attach: path => call('vault_attach', { path }),
    resume: () => call('vault_resume'),
    close: () => call('vault_close'),
    write: ops => call('vault_write', { ops }),
    runs: sessionId => call('vault_runs', { sessionId }),
    run: id => call('vault_run', { id }),
    changePassword: password => call('vault_change_password', { password }),
    others: () => call('vault_others'),
    copySessions: (target, sessions) => call('vault_copy_sessions', { target, sessions }),
    peekMeta: (target, key) => call('vault_peek_meta', { target, key }),
    writeTo: (target, ops) => call('vault_write_to', { target, ops })
  }
}
