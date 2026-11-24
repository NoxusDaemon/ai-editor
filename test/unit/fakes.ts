import { vi } from 'vitest'
import type { Clipboard } from '~/services/clipboard'
import { provideServices, type Dialogs, type Page, type PasswordRequest } from '~/services/container'
import { basename, type FileRef, type FileSystem, type TextFile } from '~/services/files'
import type { GenerateRequest, GenerateStats, LlmProvider, ModelOption } from '~/services/llm'
import { VAULT_PAGE_SIZE, VaultError, type FileProbe, type MemoryRow, type RunRow, type SessionRow, type Vault, type VaultContents, type VaultOp } from '~/services/vault'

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
}

/** In-memory workspace databases, at paths on the fake disk. Behaves like the Rust side: one open at a time. */
export class FakeVault implements Vault {
  vaults = new Map<string, StoredVault>()
  openPath: string | null = null
  failWrites = false
  /** Every batch written, in order. */
  batches: VaultOp[][] = []

  constructor(private files: FakeFiles) {}

  private current(): StoredVault {
    const vault = this.openPath && this.vaults.get(this.openPath)
    if (!vault) throw new VaultError('other', 'No workspace is open.')
    return vault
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

  async probe(path: string): Promise<FileProbe> {
    const bytes = this.files.disk.get(path)
    if (!bytes) throw new VaultError('other', 'File not found')
    const text = new TextDecoder().decode(bytes.slice(0, 16)).trimStart()
    const kind = text.startsWith('AIEDITOR') ? 'envelope' : /^[{[]/.test(text) ? 'json' : 'other'
    return { kind, size: bytes.byteLength }
  }

  async create(path: string, password: string) {
    if (path === this.openPath) throw new VaultError('other', 'That workspace is open.')
    this.seed(path, password)
    this.openPath = path
  }

  async open(path: string, password: string): Promise<VaultContents> {
    const vault = this.vaults.get(path)
    if (!vault) throw new VaultError('wrongPassword', 'Incorrect password, or this file is not an AI Editor workspace.')
    if (vault.password !== password) throw new VaultError('wrongPassword', 'Incorrect password, or this file is not an AI Editor workspace.')
    this.openPath = path
    return {
      meta: Object.fromEntries(vault.meta),
      sessions: [...vault.sessions.values()].sort((a, b) => a.position - b.position),
      memories: [...vault.memories.values()]
    }
  }

  async resume() {
    const vault = this.openPath && this.vaults.get(this.openPath)
    if (!vault) return null
    return {
      path: this.openPath!,
      contents: {
        meta: Object.fromEntries(vault.meta),
        sessions: [...vault.sessions.values()].sort((a, b) => a.position - b.position),
        memories: [...vault.memories.values()]
      }
    }
  }

  async close() {
    this.openPath = null
  }

  async write(ops: VaultOp[]) {
    if (this.failWrites) throw new VaultError('other', 'Disk full')
    const vault = this.current()
    this.batches.push(ops)
    for (const op of ops) {
      if (op.op === 'putMeta') vault.meta.set(op.key, op.value)
      else if (op.op === 'deleteMeta') vault.meta.delete(op.key)
      else if (op.op === 'putSession') vault.sessions.set(op.id, { id: op.id, position: op.position, data: op.data })
      else if (op.op === 'putRun') vault.runs.set(op.id, { id: op.id, sessionId: op.sessionId, startedAt: op.startedAt, summary: op.summary, data: op.data })
      else if (op.op === 'deleteRun') vault.runs.delete(op.id)
      else if (op.op === 'putMemory') vault.memories.set(op.id, { id: op.id, sessionId: op.sessionId, nodeId: op.nodeId, position: op.position, data: op.data })
      else if (op.op === 'deleteMemory') vault.memories.delete(op.id)
      else {
        vault.sessions.delete(op.id)
        for (const [id, run] of vault.runs) if (run.sessionId === op.id) vault.runs.delete(id)
        for (const [id, memory] of vault.memories) if (memory.sessionId === op.id) vault.memories.delete(id)
      }
    }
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

  provideServices({ vault, files, dialogs, llm, clipboard, page })

  /** Answers password prompts like the real dialog: tries each password until `verify` accepts one. */
  function answerPasswords(...passwords: string[]) {
    dialogs.askPassword.mockImplementation(async (request: PasswordRequest) => {
      for (const password of passwords) {
        if (!request.verify || await request.verify(password)) return password
      }
      return null
    })
  }

  return { files, vault, dialogs, llm, clipboard, page, answerPasswords }
}
