import { vi } from 'vitest'
import type { Clipboard } from '~/services/clipboard'
import { provideServices, type Dialogs, type Page, type PasswordRequest } from '~/services/container'
import { basename, type FileRef, type FileSystem, type TextFile } from '~/services/files'
import type { GenerateRequest, GenerateStats, LlmProvider, ModelOption } from '~/services/llm'
import {
  VAULT_PAGE_SIZE,
  VaultError,
  type FileProbe,
  type MemoryRow,
  type OpenedVault,
  type OpenWorkspace,
  type RunRow,
  type SessionCopy,
  type SessionRow,
  type Vault,
  type VaultChange,
  type VaultContents,
  type VaultMessage,
  type VaultOp,
  type WriteResult
} from '~/services/vault'
import type { Windows } from '~/services/windows'

/** In-memory file system: paths map to bytes; tests choose what the dialogs return. */
export class FakeFiles implements FileSystem {
  disk = new Map<string, Uint8Array>()
  nextOpen: string | null = null
  nextSave: string | null = null
  /** What `droppedPaths` reports, or `null` as on platforms that can't tell. */
  nextDropped: string[] | null = null
  failWrites = false
  writes: string[] = []
  nextTextFiles: TextFile[] = []

  async pickFile() {
    return this.nextOpen ? { name: basename(this.nextOpen), path: this.nextOpen } : null
  }

  async read(path: string) {
    const bytes = this.disk.get(path)
    if (!bytes) throw new Error('File not found')
    return bytes
  }

  async pickSaveTarget() {
    return this.nextSave ? { name: basename(this.nextSave), path: this.nextSave } : null
  }

  async write(ref: FileRef, bytes: Uint8Array) {
    if (this.failWrites) throw new Error('Disk full')
    this.writes.push(ref.path)
    this.disk.set(ref.path, bytes)
  }

  async droppedPaths() {
    return this.nextDropped?.map(path => ({ name: basename(path), path })) ?? null
  }

  async pickTextFiles() {
    return this.nextTextFiles
  }
}

interface StoredVault {
  password: string
  meta: Map<string, string>
  sessions: Map<string, SessionRow>
  runs: Map<string, RunRow & { data: string }>
  memories: Map<string, MemoryRow>
  /** Set while some window has it open: its `vault` number, revisions and windows. */
  open?: { id: number, revision: number, revisions: Map<string, number>, windows: Set<string> }
}

const rowKey = (op: VaultOp): string | null =>
  op.op === 'putSession' || op.op === 'deleteSession' ? `s:${op.id}` : op.op === 'putMeta' || op.op === 'deleteMeta' ? `m:${op.key}` : null

/**
 * In-memory workspace databases, at paths on the fake disk, behaving like the
 * app's registry of open workspaces: this page is window `main`; tests can
 * open workspaces in other windows and write from them (`openElsewhere`, `writeAs`).
 */
export class FakeVault implements Vault {
  vaults = new Map<string, StoredVault>()
  failWrites = false
  /** Every batch this window wrote, in order. */
  batches: VaultOp[][] = []
  /** What this window was told, in order. */
  messages: VaultMessage[] = []
  private listener: ((message: VaultMessage) => void) | undefined
  private nextId = 1
  readonly window = 'main'

  constructor(private files: FakeFiles) {}

  /** The workspace this window shows. */
  get openPath(): string | null {
    return [...this.vaults].find(([, vault]) => vault.open?.windows.has(this.window))?.[0] ?? null
  }

  private current(): StoredVault {
    const vault = this.openPath && this.vaults.get(this.openPath)
    if (!vault) throw new VaultError('other', 'No workspace is open.')
    return vault
  }

  private openOrFail(path: string): StoredVault & { open: NonNullable<StoredVault['open']> } {
    const vault = this.vaults.get(path)
    if (!vault?.open) throw new VaultError('other', `${path} is not open in any window.`)
    return vault as StoredVault & { open: NonNullable<StoredVault['open']> }
  }

  /** Puts a vault on the fake disk, as if made earlier. */
  seed(path: string, password: string, contents: Partial<VaultContents> = {}) {
    this.vaults.set(path, {
      password,
      meta: new Map(Object.entries(contents.meta ?? {})),
      sessions: new Map((contents.sessions ?? []).map(row => [row.id, row])),
      runs: new Map(),
      memories: new Map((contents.memories ?? []).map(row => [row.id, row]))
    })
    // A vault is whole pages of random-looking bytes.
    this.files.disk.set(path, new Uint8Array(VAULT_PAGE_SIZE).fill(7))
  }

  private deliver(path: string, except: string | null, changes: VaultChange[]) {
    const open = this.vaults.get(path)?.open
    if (open?.windows.has(this.window) && except !== this.window && changes.length) this.tell({ kind: 'changes', vault: open.id, changes })
  }

  private tell(message: VaultMessage) {
    this.messages.push(message)
    if (this.held) this.held.push(message)
    else this.listener?.(message)
  }

  /** Messages kept back, as if still on their way: this window writes before hearing of other windows' writes. */
  private held: VaultMessage[] | null = null

  hold() {
    this.held ??= []
  }

  release() {
    const held = this.held ?? []
    this.held = null
    for (const message of held) this.listener?.(message)
  }

  private show(window: string, path: string) {
    this.detach(window)
    const vault = this.vaults.get(path)!
    vault.open ??= { id: this.nextId++, revision: 0, revisions: new Map(), windows: new Set() }
    vault.open.windows.add(window)
    if (window !== this.window) this.tell({ kind: 'workspaces' })
  }

  private detach(window: string) {
    for (const vault of this.vaults.values()) {
      if (!vault.open?.windows.delete(window)) continue
      if (!vault.open.windows.size) delete vault.open
      if (window !== this.window) this.tell({ kind: 'workspaces' })
    }
  }

  private opened(path: string): OpenedVault {
    const vault = this.openOrFail(path)
    const revision = (key: string) => vault.open.revisions.get(key) ?? 0
    return {
      vault: vault.open.id,
      path,
      meta: Object.fromEntries(vault.meta),
      metaRevisions: Object.fromEntries([...vault.meta.keys()].map(key => [key, revision(`m:${key}`)])),
      sessions: [...vault.sessions.values()].sort((a, b) => a.position - b.position).map(row => ({ ...row, revision: revision(`s:${row.id}`) })),
      memories: [...vault.memories.values()]
    }
  }

  private rowNow(key: string, vault: StoredVault & { open: NonNullable<StoredVault['open']> }): VaultChange {
    const revision = vault.open.revisions.get(key) ?? 0
    const id = key.slice(2)
    if (key.startsWith('s:')) {
      const row = vault.sessions.get(id)
      return { kind: 'session', id, revision, row: row ? { position: row.position, data: row.data } : null }
    }
    return { kind: 'meta', key: id, revision, value: vault.meta.get(id) ?? null }
  }

  /** Writes a batch like the app does: refused if a row changed since its `base`, else every row gets the next revision. */
  private apply(path: string, ops: VaultOp[], writer: string): WriteResult {
    const vault = this.openOrFail(path)
    const conflicts: VaultChange[] = []
    for (const op of ops) {
      const key = rowKey(op)
      if (!key || !('base' in op) || op.base === undefined) continue
      if ((vault.open.revisions.get(key) ?? 0) !== op.base && !conflicts.some(c => (c.kind === 'session' ? `s:${c.id}` : c.kind === 'meta' ? `m:${c.key}` : '') === key)) {
        conflicts.push(this.rowNow(key, vault))
      }
    }
    if (conflicts.length) return { revision: vault.open.revision, conflicts }
    const revision = ++vault.open.revision
    const changes: VaultChange[] = []
    const runsChanged = (sessionId: string) => {
      if (!changes.some(c => c.kind === 'runs' && c.sessionId === sessionId)) changes.push({ kind: 'runs', sessionId })
    }
    for (const op of ops) {
      const key = rowKey(op)
      if (key) vault.open.revisions.set(key, revision)
      if (op.op === 'putMeta') {
        vault.meta.set(op.key, op.value)
        changes.push({ kind: 'meta', key: op.key, revision, value: op.value })
      } else if (op.op === 'deleteMeta') {
        vault.meta.delete(op.key)
        changes.push({ kind: 'meta', key: op.key, revision, value: null })
      } else if (op.op === 'putSession') {
        vault.sessions.set(op.id, { id: op.id, position: op.position, data: op.data })
        changes.push({ kind: 'session', id: op.id, revision, row: { position: op.position, data: op.data } })
      } else if (op.op === 'putRun') {
        vault.runs.set(op.id, { id: op.id, sessionId: op.sessionId, startedAt: op.startedAt, summary: op.summary, data: op.data })
        runsChanged(op.sessionId)
      } else if (op.op === 'deleteRun') {
        const run = vault.runs.get(op.id)
        vault.runs.delete(op.id)
        if (run) runsChanged(run.sessionId)
      } else if (op.op === 'putMemory') {
        vault.memories.set(op.id, { id: op.id, sessionId: op.sessionId, nodeId: op.nodeId, position: op.position, data: op.data })
      } else if (op.op === 'deleteMemory') {
        vault.memories.delete(op.id)
      } else {
        vault.sessions.delete(op.id)
        for (const [id, run] of vault.runs) if (run.sessionId === op.id) vault.runs.delete(id)
        for (const [id, memory] of vault.memories) if (memory.sessionId === op.id) vault.memories.delete(id)
        changes.push({ kind: 'session', id: op.id, revision, row: null })
      }
    }
    this.deliver(path, writer, changes)
    return { revision, conflicts: [] }
  }

  // ── As another window ───────────────────────────────────────────────

  /** Opens the vault at `path` in another window (as if unlocked there). */
  openElsewhere(path: string, window = 'window-1') {
    this.show(window, path)
  }

  closeElsewhere(window = 'window-1') {
    this.detach(window)
  }

  /** Writes a batch as another window showing the vault at `path` would. */
  writeAs(path: string, ops: VaultOp[], window = 'window-1'): WriteResult {
    return this.apply(path, ops, window)
  }

  // ── The Vault service ───────────────────────────────────────────────

  async watch(listener: (message: VaultMessage) => void) {
    this.listener = listener
  }

  async probe(path: string): Promise<FileProbe> {
    const bytes = this.files.disk.get(path)
    if (!bytes) throw new VaultError('other', 'File not found')
    const text = new TextDecoder().decode(bytes.slice(0, 16)).trimStart()
    const kind = text.startsWith('AIEDITOR') ? 'envelope' : /^[{[]/.test(text) ? 'json' : 'other'
    return { kind, size: bytes.byteLength }
  }

  async create(path: string, password: string) {
    if (this.vaults.get(path)?.open) throw new VaultError('other', 'That workspace is open in a window. Choose another file.')
    this.seed(path, password)
    this.show(this.window, path)
    return this.vaults.get(path)!.open!.id
  }

  async open(path: string, password: string): Promise<OpenedVault> {
    const attached = await this.attach(path)
    if (attached) return attached
    const vault = this.vaults.get(path)
    if (!vault || vault.password !== password) throw new VaultError('wrongPassword', 'Incorrect password, or this file is not an AI Editor workspace.')
    this.show(this.window, path)
    return this.opened(path)
  }

  async attach(path: string): Promise<OpenedVault | null> {
    if (!this.vaults.get(path)?.open) return null
    this.show(this.window, path)
    return this.opened(path)
  }

  async resume() {
    return this.openPath ? this.opened(this.openPath) : null
  }

  async close() {
    this.detach(this.window)
  }

  async write(ops: VaultOp[]) {
    if (this.failWrites) throw new VaultError('other', 'Disk full')
    const path = this.openPath
    if (!path) throw new VaultError('other', 'No workspace is open.')
    const result = this.apply(path, ops, this.window)
    if (!result.conflicts.length) this.batches.push(ops)
    return result
  }

  async runs(sessionId: string): Promise<RunRow[]> {
    return [...this.current().runs.values()]
      .filter(run => run.sessionId === sessionId)
      .sort((a, b) => b.startedAt - a.startedAt)
      .map(({ data: _data, ...row }) => row)
  }

  async run(id: string) {
    return this.current().runs.get(id)?.data ?? null
  }

  async changePassword(password: string) {
    this.current().password = password
  }

  async others(): Promise<OpenWorkspace[]> {
    return [...this.vaults]
      .filter(([, vault]) => vault.open && !vault.open.windows.has(this.window))
      .map(([path, vault]) => ({ path, name: basename(path), windows: vault.open!.windows.size }))
  }

  async copySessions(target: string, copies: SessionCopy[]) {
    if (this.failWrites) throw new VaultError('other', 'Disk full')
    const source = this.current()
    const into = this.openOrFail(target)
    if (into === source) throw new VaultError('other', 'The sessions are already in that workspace.')
    if (copies.some(copy => into.sessions.has(copy.id))) throw new VaultError('other', 'UNIQUE constraint failed: sessions.id')
    const revision = ++into.open.revision
    let position = Math.max(-1, ...[...into.sessions.values()].map(row => row.position)) + 1
    const changes: VaultChange[] = []
    for (const copy of copies) {
      into.sessions.set(copy.id, { id: copy.id, position, data: copy.data })
      into.open.revisions.set(`s:${copy.id}`, revision)
      for (const run of source.runs.values()) {
        if (run.sessionId !== copy.from) continue
        const id = crypto.randomUUID()
        into.runs.set(id, { ...run, id, sessionId: copy.id })
      }
      for (const memory of source.memories.values()) {
        if (memory.sessionId !== copy.from) continue
        const id = crypto.randomUUID()
        into.memories.set(id, { ...memory, id, sessionId: copy.id })
      }
      changes.push({ kind: 'session', id: copy.id, revision, row: { position, data: copy.data } })
      position++
    }
    this.deliver(target, null, changes)
  }

  async peekMeta(target: string, key: string) {
    const vault = this.openOrFail(target)
    return { value: vault.meta.get(key) ?? null, revision: vault.open.revisions.get(`m:${key}`) ?? 0 }
  }

  async writeTo(target: string, ops: VaultOp[]) {
    if (this.failWrites) throw new VaultError('other', 'Disk full')
    return this.apply(target, ops, this.window)
  }

  /** The sessions stored in the vault at `path`, parsed. */
  storedSessions(path = this.openPath!) {
    return [...this.vaults.get(path)!.sessions.values()].sort((a, b) => a.position - b.position).map(row => JSON.parse(row.data))
  }
}

export function createFakeServices() {
  const files = new FakeFiles()
  const vault = new FakeVault(files)
  const dialogs = {
    askPassword: vi.fn<Dialogs['askPassword']>(async () => null),
    confirm: vi.fn<Dialogs['confirm']>(async () => true),
    prompt: vi.fn<Dialogs['prompt']>(async () => null),
    notify: vi.fn<Dialogs['notify']>()
  }
  const llm = {
    listModels: vi.fn<LlmProvider['listModels']>(async (): Promise<ModelOption[]> => []),
    generate: vi.fn<(request: GenerateRequest) => Promise<GenerateStats>>(async () => ({ stopReason: 'eosFound' })),
    embed: vi.fn<LlmProvider['embed']>(async (_model, texts) => texts.map(() => [1, 0]))
  } satisfies LlmProvider

  const clipboard = {
    readText: vi.fn<Clipboard['readText']>(async () => null),
    writeSecret: vi.fn<Clipboard['writeSecret']>(async () => {}),
    clear: vi.fn<Clipboard['clear']>(async () => {})
  }

  const page = {
    reload: vi.fn<Page['reload']>(async () => {})
  }

  const windows = {
    open: vi.fn<Windows['open']>(async () => {})
  }

  provideServices({ vault, files, dialogs, llm, clipboard, page, windows })

  /** Answers password prompts like the real dialog: tries each password until `verify` accepts one. */
  function answerPasswords(...passwords: string[]) {
    dialogs.askPassword.mockImplementation(async (request: PasswordRequest) => {
      for (const password of passwords) {
        if (!request.verify || await request.verify(password)) return password
      }
      return null
    })
  }

  return { files, vault, dialogs, llm, clipboard, page, windows, answerPasswords }
}
