/**
 * The workspace database: an encrypted SQLCipher file the app writes every
 * change into as it happens. Reached through the app's typed `vault_*`
 * commands (`src-tauri/src/lib.rs`), only at paths picked in a dialog or
 * dropped on the window during this launch.
 */
import { invoke } from '@tauri-apps/api/core'

export interface SessionRow {
  id: string
  position: number
  /** JSON of the session. */
  data: string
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
  sessions: SessionRow[]
  memories: MemoryRow[]
}

/** One change. A batch of them is applied in a single transaction. */
export type VaultOp
  = | { op: 'putMeta', key: string, value: string }
    | { op: 'deleteMeta', key: string }
    | { op: 'putSession', id: string, position: number, data: string }
    /** Also deletes the session's runs and memories. */
    | { op: 'deleteSession', id: string }
    | { op: 'putRun', id: string, sessionId: string, startedAt: number, summary: string, data: string }
    | { op: 'deleteRun', id: string }
    | { op: 'putMemory', id: string, sessionId: string, nodeId: string, position: number, data: string }
    | { op: 'deleteMemory', id: string }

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

export interface Vault {
  /** What kind of file is at `path`, to tell a workspace from an exported session before asking for a password. */
  probe(path: string): Promise<FileProbe>
  /** Makes a new, empty workspace at `path` (replacing the file there) and keeps it open. */
  create(path: string, password: string): Promise<void>
  /** Opens the workspace at `path`, closing the one open before. Throws `VaultError` ('wrongPassword', 'locked', …). */
  open(path: string, password: string): Promise<VaultContents>
  /**
   * The workspace still open from before the page reloaded, if any: it stays
   * open and unlocked for the rest of the launch, so the page picks it up again.
   */
  resume(): Promise<{ path: string, contents: VaultContents } | null>
  close(): Promise<void>
  write(ops: VaultOp[]): Promise<void>
  /** A session's runs, newest first. */
  runs(sessionId: string): Promise<RunRow[]>
  run(id: string): Promise<string | null>
  changePassword(password: string): Promise<void>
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
    probe: path => call('vault_probe', { path }),
    create: (path, password) => call('vault_create', { path, password }),
    open: (path, password) => call('vault_open', { path, password }),
    resume: () => call('vault_resume'),
    close: () => call('vault_close'),
    write: ops => call('vault_write', { ops }),
    runs: sessionId => call('vault_runs', { sessionId }),
    run: id => call('vault_run', { id }),
    changePassword: password => call('vault_change_password', { password })
  }
}
