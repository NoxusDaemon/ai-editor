import { createEventHook, useDebounceFn } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'
import { createCipher, DecryptionError } from '~/lib/crypto'
import { decryptDocument, encodeEncryptedDocument, encodeJsonDocument, inspectDocument } from '~/lib/document'
import { cloneFlow } from '~/lib/flow/graph'
import { merge3, mergeOrder, type MergeOptions } from '~/lib/merge'
import { FILE_VERSION, InvalidDocumentError, parseSession, parseSidebars, readSidebars } from '~/lib/schema'
import { createDefaultSession, createSidebars, isArchived, type Session, type Sidebars, type Workspace } from '~/lib/workspace'
import { errorMessage, useServices } from '~/services/container'
import { withExtension, type DocumentKind, type FileRef } from '~/services/files'
import { VAULT_PAGE_SIZE, VaultError, type OpenedVault, type OpenWorkspace, type VaultChange, type VaultMessage, type VaultOp } from '~/services/vault'
import { useSettingsStore } from './settings'
import { useWorkspaceStore } from './workspace'

export type SaveStatus = 'idle' | 'saving' | 'error'

/** Edits are written this long after the last one, and at least this often while they keep coming. */
export const WRITE_DELAY_MS = 300
export const WRITE_MAX_WAIT_MS = 2000
/** After a failed write, try again this long later. */
export const WRITE_RETRY_MS = 3000
/** New passwords must be at least this long. */
export const MIN_PASSWORD_LENGTH = 8
/** A write refused because another window changed the same rows is merged and tried again this often before giving up for now. */
export const MERGE_ATTEMPTS = 5

/**
 * Meta rows every window showing the workspace shares, merged when two change
 * them. The others (the tab shown) are each window's own: written, never taken
 * from another window.
 */
const SHARED_META = new Set(['sidebars', 'apiKeys'])

/** What the database holds, as last written or heard from another window: rows compared by their JSON. */
interface Written {
  sessions: Map<string, { position: number, data: string }>
  meta: Map<string, string>
}

interface Snapshot {
  sessions: { id: string, position: number, data: string }[]
  meta: Map<string, string>
}

type SessionChange = Extract<VaultChange, { kind: 'session' }>

const emptyWritten = (): Written => ({ sessions: new Map(), meta: new Map() })

const sessionKey = (id: string) => `s:${id}`
const metaKey = (key: string) => `m:${key}`

/** The API keys a workspace holds, ignoring anything that isn't a key for a server. */
function parseApiKeys(stored: string | undefined | null): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(stored ?? '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== ''))
  } catch {
    return {}
  }
}

/** A session as plain JSON, the way the database holds it once read. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value))

/** Rows' ids in tab order. */
const rowOrder = (rows: Written['sessions']) =>
  [...rows].sort(([a, x], [b, y]) => x.position - y.position || (a < b ? -1 : a > b ? 1 : 0)).map(([id]) => id)

/** The user chose to keep the open workspace rather than lose its unwritten changes. */
class SwitchCancelled extends Error {}

/** Whether dropped bytes are an exported file rather than a workspace (always whole pages of random-looking bytes). */
function isExport(bytes: Uint8Array, name: string): boolean {
  try {
    inspectDocument(bytes)
  } catch {
    return false
  }
  return /\.(json|aienc)$/i.test(name) || bytes.byteLength % VAULT_PAGE_SIZE !== 0
}

/**
 * The workspace this window shows: an encrypted database file, picked or
 * dropped every time the app starts. Every change is written into it as it
 * happens, so there is nothing to save and nothing to lose in a crash.
 * Exported files (JSON or `.aienc`) can be imported as sessions, and sessions
 * exported to them.
 *
 * Other windows may show the same workspace. What they write arrives here and
 * is merged with this window's changes not yet written; a write refused
 * because another window changed the same rows first is merged and sent again.
 */
export const useVaultStore = defineStore('vault', () => {
  const workspace = useWorkspaceStore()
  const settings = useSettingsStore()

  const file = shallowRef<FileRef | null>(null)
  const status = ref<SaveStatus>('idle')
  const lastError = ref<string | null>(null)
  const lastSavedAt = ref<Date | null>(null)
  /** Opening or creating a workspace. */
  const busy = ref(false)
  const isOpen = computed(() => file.value !== null)
  const fileName = computed(() => file.value?.name ?? '')
  /**
   * API keys for OpenAI-compatible servers, by the server's address, so a key
   * is only ever sent to the server it was entered for. Kept in the workspace,
   * encrypted with it; never exported, and never in local storage.
   */
  const apiKeys = ref<Record<string, string>>({})
  /** Workspaces open in other windows, to copy or move sessions and snippets to. */
  const others = ref<OpenWorkspace[]>([])
  const runsChanged = createEventHook<string>()

  function setApiKey(server: string, key: string) {
    const others = Object.entries(apiKeys.value).filter(([address]) => address !== server)
    apiKeys.value = Object.fromEntries(key ? [...others, [server, key]] : others)
  }

  let written = emptyWritten()
  /** Each row's revision as this window last knew it, deleted rows included: what writes are based on. */
  let revisions = new Map<string, number>()
  /** The app's number for the workspace shown, to tell its messages from those of one shown before. */
  let vaultId: number | null = null
  /** Messages for a workspace being opened, which may arrive before it is shown. */
  let early: Extract<VaultMessage, { kind: 'changes' }>[] = []
  let writes: Promise<boolean> = Promise.resolve(true)
  let retry: ReturnType<typeof setTimeout> | undefined
  /**
   * While another workspace is being opened or created, nothing is written:
   * the database may already be the new one while the editor still shows the old.
   */
  let switching = false

  function report(title: string, error: unknown) {
    useServices().dialogs.notify({ title, description: errorMessage(error), color: 'error' })
  }

  // ── Writing changes ─────────────────────────────────────────────────

  function snapshot(): Snapshot {
    return {
      sessions: workspace.sessions.map((session, position) => ({ id: session.id, position, data: JSON.stringify(session) })),
      meta: new Map([
        ['format', String(FILE_VERSION)],
        ['activeId', workspace.activeId],
        ['sidebars', JSON.stringify(workspace.sidebars)],
        // A workspace that never had an API key gets no row for them.
        ...(Object.keys(apiKeys.value).length || written.meta.has('apiKeys') ? [['apiKeys', JSON.stringify(apiKeys.value)] as const] : [])
      ])
    }
  }

  const base = (key: string) => revisions.get(key) ?? 0

  function diff(next: Snapshot): VaultOp[] {
    const ops: VaultOp[] = []
    for (const { id, position, data } of next.sessions) {
      const before = written.sessions.get(id)
      if (before?.data !== data || before.position !== position) ops.push({ op: 'putSession', id, position, data, base: base(sessionKey(id)) })
    }
    const ids = new Set(next.sessions.map(session => session.id))
    for (const id of written.sessions.keys()) {
      if (!ids.has(id)) ops.push({ op: 'deleteSession', id, base: base(sessionKey(id)) })
    }
    for (const [key, value] of next.meta) {
      if (written.meta.get(key) !== value) ops.push({ op: 'putMeta', key, value, ...(SHARED_META.has(key) && { base: base(metaKey(key)) }) })
    }
    return ops
  }

  function remember(next: Snapshot, ops: VaultOp[], revision: number) {
    written = {
      sessions: new Map(next.sessions.map(({ id, position, data }) => [id, { position, data }])),
      meta: new Map(next.meta)
    }
    for (const op of ops) {
      if (op.op === 'putSession' || op.op === 'deleteSession') revisions.set(sessionKey(op.id), revision)
      else if (op.op === 'putMeta' || op.op === 'deleteMeta') revisions.set(metaKey(op.key), revision)
    }
  }

  /** Queues database work behind the writes already queued, so they land in order. */
  function enqueue(work: () => Promise<boolean>): Promise<boolean> {
    const result = writes.then(work, work)
    writes = result
    return result
  }

  /**
   * Writes everything that changed since the last write. Resolves to `false`
   * if it failed; the next change, or a retry shortly after, tries again.
   */
  function flush(): Promise<boolean> {
    clearTimeout(retry)
    return enqueue(async () => {
      if (!file.value || switching) return true
      const failedBefore = status.value === 'error'
      try {
        for (let attempt = 1; ; attempt++) {
          const next = snapshot()
          const ops = diff(next)
          if (!ops.length) {
            if (status.value === 'saving') status.value = 'idle'
            return true
          }
          status.value = 'saving'
          const result = await useServices().vault.write(ops)
          if (!result.conflicts.length) {
            remember(next, ops, result.revision)
            status.value = 'idle'
            lastError.value = null
            lastSavedAt.value = new Date()
            return true
          }
          // Another window wrote some of these rows first: take its changes in and try again.
          applyChanges(result.conflicts)
          if (attempt >= MERGE_ATTEMPTS) throw new Error('Another window keeps changing the same sessions at the same time.')
        }
      } catch (error) {
        status.value = 'error'
        lastError.value = errorMessage(error)
        // Don't repeat the same toast on every attempt.
        if (!failedBefore) report('Could not write to the workspace', error)
        retry = setTimeout(() => void flush(), WRITE_RETRY_MS)
        return false
      }
    })
  }

  /** Writes other rows (runs, memories) in order with the workspace's own changes. */
  function write(ops: VaultOp[]): Promise<boolean> {
    if (!ops.length) return Promise.resolve(true)
    return enqueue(async () => {
      if (!file.value || switching) return false
      try {
        await useServices().vault.write(ops)
        return true
      } catch (error) {
        report('Could not write to the workspace', error)
        return false
      }
    })
  }

  const scheduleFlush = useDebounceFn(() => void flush(), WRITE_DELAY_MS, { maxWait: WRITE_MAX_WAIT_MS })

  watch([() => workspace.sessions, () => workspace.sidebars, () => workspace.activeId, apiKeys], () => {
    if (file.value) void scheduleFlush()
  }, { deep: true })

  // ── Changes from other windows ──────────────────────────────────────

  /** Takes in rows another window wrote (or that a refused write found changed), merged with this window's changes. */
  function applyChanges(changes: VaultChange[]) {
    const sessions: SessionChange[] = []
    for (const change of changes) {
      if (change.kind === 'runs') {
        void runsChanged.trigger(change.sessionId)
        continue
      }
      const key = change.kind === 'session' ? sessionKey(change.id) : metaKey(change.key)
      // Already known: it is this window's own write, or one taken in before.
      if (change.revision <= base(key)) continue
      revisions.set(key, change.revision)
      if (change.kind === 'session') sessions.push(change)
      else applyMeta(change.key, change.value)
    }
    if (sessions.length) applySessions(sessions)
  }

  /**
   * Merges a shared meta row: `known` is what this window last knew, `ours`
   * what it shows, `theirs` what another window wrote. Without changes here,
   * that is simply `theirs`.
   */
  function mergeShared<T>(known: T, ours: T, theirs: T, options?: MergeOptions): { value: T, changedHere: boolean } {
    const changedHere = JSON.stringify(ours) !== JSON.stringify(known)
    return { value: changedHere ? merge3(plain(known), plain(ours), theirs, options).value : theirs, changedHere }
  }

  /** JSON text as a value, or `null` if it isn't JSON. */
  function parsed(text: string | undefined): unknown {
    try {
      return text === undefined ? null : JSON.parse(text)
    } catch {
      return null
    }
  }

  function applyMeta(key: string, value: string | null) {
    const known = written.meta.get(key)
    if (value === null) written.meta.delete(key)
    else written.meta.set(key, value)
    if (key === 'sidebars' && value !== null) {
      // Unreadable: leave the snippets shown as they are.
      const theirs = readSidebars(parsed(value))
      if (!theirs) return
      const before = readSidebars(parsed(known)) ?? createSidebars()
      // A snippet both windows changed is kept twice rather than lost.
      const merged = mergeShared(before, workspace.sidebars, theirs, { copy: item => ({ ...item, id: crypto.randomUUID() }) })
      workspace.setSidebar('left', merged.value.left)
      workspace.setSidebar('right', merged.value.right)
      if (!merged.changedHere) written.meta.set(key, JSON.stringify(workspace.sidebars))
    } else if (key === 'apiKeys') {
      const merged = mergeShared(parseApiKeys(known), apiKeys.value, parseApiKeys(value))
      apiKeys.value = merged.value
      if (!merged.changedHere && value !== null) written.meta.set(key, JSON.stringify(apiKeys.value))
    }
  }

  function applySessions(changes: SessionChange[]) {
    const { dialogs } = useServices()
    const baseOrder = rowOrder(written.sessions)
    const incoming = new Map<string, Session>()
    /** Taken as the other window left them: they count as written as they now serialise. */
    const adopted = new Set<string>()
    const removed = new Set<string>()
    const copies: { after: string, copy: Session }[] = []
    const keptDeleted: string[] = []

    for (const change of changes) {
      const known = written.sessions.get(change.id)
      const local = workspace.findSession(change.id)
      const ours = local ? JSON.stringify(local) : undefined
      // Changes here not yet written: an edit, or deleting it.
      const changedHere = local ? ours !== known?.data : known !== undefined

      if (!change.row) {
        written.sessions.delete(change.id)
        if (!local) continue
        if (changedHere) keptDeleted.push(local.title)
        else removed.add(change.id)
        continue
      }

      let theirs: Session
      try {
        theirs = parseSession(JSON.parse(change.row.data))
      } catch {
        // A session this version can't read is left as it is here.
        continue
      }
      const onlyMoved = known?.data === change.row.data
      written.sessions.set(change.id, { ...change.row })
      if (!local) {
        // Deleted here meanwhile: deleting wins, unless the other window changed it.
        if (known && onlyMoved) continue
        incoming.set(change.id, theirs)
        adopted.add(change.id)
        continue
      }
      const before = known ? plain(parseSession(JSON.parse(known.data))) : theirs
      workspace.rebaseHistory(change.id, before.flow, theirs.flow)
      if (!changedHere) {
        incoming.set(change.id, theirs)
        adopted.add(change.id)
        continue
      }
      const merged = merge3(before, plain(local), plain(theirs))
      let session: Session
      try {
        // Repairs what only the two together break, e.g. an edge to a node the other window deleted.
        session = parseSession(merged.value)
      } catch {
        session = theirs
        merged.conflicts.push('(whole session)')
      }
      incoming.set(change.id, session)
      if (merged.conflicts.length) {
        // Both changed the same thing: the other window's version is written already, so this window's is kept as a copy.
        copies.push({ after: change.id, copy: { ...plain(local), id: crypto.randomUUID(), title: `${local.title} (this window's version)` } })
      }
    }

    const oursOrder = workspace.sessions.map(session => session.id)
    const keep = new Set([...oursOrder.filter(id => !removed.has(id)), ...incoming.keys()])
    const order = mergeOrder(baseOrder, oursOrder, rowOrder(written.sessions), keep)
    for (const { after, copy } of copies) {
      order.splice(order.indexOf(after) + 1, 0, copy.id)
      incoming.set(copy.id, copy)
    }
    workspace.syncSessions(order, incoming)
    for (const id of adopted) {
      const session = workspace.findSession(id)
      const row = written.sessions.get(id)
      if (session && row) row.data = JSON.stringify(session)
    }

    for (const { after, copy } of copies) {
      dialogs.notify({
        title: `${workspace.findSession(after)?.title ?? 'A session'} was changed in another window at the same time`,
        description: `Both versions are kept: this window's is in a new tab, ${copy.title}.`,
        color: 'warning'
      })
    }
    for (const title of keptDeleted) {
      dialogs.notify({
        title: `${title} was deleted in another window`,
        description: 'It had changes here that weren\'t written yet, so it is kept.',
        color: 'warning'
      })
    }
  }

  async function refreshOthers() {
    try {
      others.value = await useServices().vault.others()
    } catch {
      // Only the copy and move menus need the list, and they show what is known.
    }
  }

  function onMessage(message: VaultMessage) {
    if (message.kind === 'workspaces') {
      void refreshOthers()
      return
    }
    // For a workspace this window is opening and doesn't show yet.
    if (vaultId === null || message.vault > vaultId) {
      early.push(message)
      return
    }
    void enqueue(async () => {
      if (message.vault === vaultId && file.value) applyChanges(message.changes)
      return true
    })
  }

  /** Hears what other windows change, and which workspaces are open in them. Once, as the page starts. */
  async function listen() {
    await useServices().vault.watch(onMessage)
    await refreshOthers()
  }

  // ── Opening, creating and closing ───────────────────────────────────

  /** Shows a workspace's contents. Sessions that can't be read are left in the file untouched. */
  function adopt(target: FileRef, contents: OpenedVault): number {
    const version = Number(contents.meta.format ?? FILE_VERSION)
    if (version > FILE_VERSION) {
      throw new InvalidDocumentError(`This workspace was saved by a newer version of AI Editor (format v${version}).`)
    }
    const sessions: Session[] = []
    let unreadable = 0
    for (const row of contents.sessions) {
      try {
        sessions.push(parseSession(JSON.parse(row.data)))
      } catch {
        unreadable++
      }
    }
    let sidebars = createSidebars()
    try {
      if (contents.meta.sidebars) sidebars = parseSidebars(JSON.parse(contents.meta.sidebars))
    } catch {
      // Damaged snippets aren't worth refusing the workspace over.
    }
    workspace.restore({ sessions, sidebars })
    if (contents.meta.activeId) workspace.select(contents.meta.activeId)
    apiKeys.value = parseApiKeys(contents.meta.apiKeys)
    // Sessions count as written as they now serialise, so opening rewrites none of them,
    // and rows that couldn't be read are never touched. A session made because the
    // workspace was empty is new, so it gets written.
    const loaded = new Set(sessions.map(session => session.id))
    written = {
      sessions: new Map(snapshot().sessions.filter(row => loaded.has(row.id)).map(({ id, position, data }) => [id, { position, data }])),
      meta: new Map(Object.entries(contents.meta))
    }
    revisions = new Map([
      ...contents.sessions.map(row => [sessionKey(row.id), row.revision ?? 0] as const),
      ...Object.entries(contents.metaRevisions ?? {}).map(([key, revision]) => [metaKey(key), revision] as const)
    ])
    vaultId = contents.vault
    file.value = target
    status.value = 'idle'
    lastError.value = null
    lastSavedAt.value = null
    const caughtUp = early.filter(message => message.vault === contents.vault)
    early = []
    for (const message of caughtUp) applyChanges(message.changes)
    void refreshOthers()
    return unreadable
  }

  /**
   * Writes the open workspace's last changes. If that fails, asks whether to
   * go on without them. `true` when it is fine to close or replace it.
   */
  async function settle(): Promise<boolean> {
    if (!file.value || await flush()) return true
    return useServices().dialogs.confirm({
      title: 'Leave without the latest changes?',
      description: `The last changes could not be written to ${fileName.value}: ${lastError.value ?? 'unknown error'}`,
      confirmLabel: 'Leave anyway',
      danger: true
    })
  }

  /** Back to the start screen, with nothing open. */
  function forget() {
    clearTimeout(retry)
    file.value = null
    written = emptyWritten()
    revisions = new Map()
    vaultId = null
    status.value = 'idle'
    lastError.value = null
    apiKeys.value = {}
    workspace.restore({ sessions: [], sidebars: createSidebars() })
  }

  /**
   * Closes the workspace in this window, back to the start screen (other
   * windows showing it keep it open). `false` if the user kept it open.
   */
  async function close(): Promise<boolean> {
    if (!file.value) return true
    if (!await settle()) return false
    forget()
    await enqueue(async () => {
      await useServices().vault.close().catch(error => report('Could not close the workspace cleanly', error))
      return true
    })
    void refreshOthers()
    return true
  }

  /**
   * Runs `swap` (opening or creating a database, which closes the one open)
   * after writing the open workspace's last changes, holding writes back meanwhile.
   */
  async function switchTo<T>(swap: () => Promise<T>): Promise<T> {
    if (!await settle()) throw new SwitchCancelled()
    switching = true
    try {
      return await swap()
    } finally {
      switching = false
    }
  }

  /** Makes a new encrypted workspace, with one session (or `sessions`, e.g. imported ones). */
  async function create(seed?: Workspace): Promise<boolean> {
    const { files, dialogs, vault } = useServices()
    let target: FileRef | null
    try {
      target = await files.pickSaveTarget('vault', withExtension(seed ? 'imported' : 'workspace', 'vault'))
    } catch (error) {
      report('Could not create a workspace', error)
      return false
    }
    if (!target || target.path === file.value?.path) {
      if (target) dialogs.notify({ title: 'That workspace is open', description: 'Choose another file for the new workspace.', color: 'warning' })
      return false
    }
    const password = await dialogs.askPassword({
      title: 'Choose a password',
      description: `${target.name} is encrypted with this password. It cannot be recovered if you forget it.`,
      submitLabel: 'Create workspace',
      confirm: true,
      minLength: MIN_PASSWORD_LENGTH
    })
    if (password === null) return false

    busy.value = true
    try {
      await switchTo(async () => {
        const id = await vault.create(target.path, password)
        adopt(target, { vault: id, path: target.path, meta: {}, sessions: [], memories: [] })
      })
      workspace.restore(seed ?? { sessions: [createDefaultSession('Session 1', settings.defaultModel)], sidebars: createSidebars() })
      await flush()
      return true
    } catch (error) {
      if (!(error instanceof SwitchCancelled)) report(`Could not create ${target.name}`, error)
      return false
    } finally {
      busy.value = false
    }
  }

  /**
   * Picks up the workspace this window showed before the page reloaded: it is
   * still open (and unlocked) in the app, which would otherwise refuse to open it again.
   */
  async function resume(): Promise<boolean> {
    if (file.value) return true
    busy.value = true
    try {
      const resumed = await useServices().vault.resume()
      if (!resumed) return false
      adopt({ path: resumed.path, name: resumed.path.split(/[\\/]/).pop() || resumed.path }, resumed)
      return true
    } catch (error) {
      report('Could not reopen the workspace', error)
      return false
    } finally {
      busy.value = false
    }
  }

  /**
   * Opens the workspace at `target`: straight away if another window has it
   * open (it is unlocked already), else after asking for its password.
   */
  async function unlock(target: FileRef): Promise<boolean> {
    const { dialogs, vault } = useServices()
    if (target.path === file.value?.path) return true
    // Set inside callbacks, so not narrowed by this first value.
    let contents = null as OpenedVault | null
    busy.value = true
    try {
      const unreadable = await switchTo(async () => {
        contents = await vault.attach(target.path)
        if (!contents) {
          await dialogs.askPassword({
            title: `Unlock ${target.name}`,
            description: 'Enter the workspace\'s password.',
            submitLabel: 'Unlock',
            verify: async (candidate) => {
              try {
                contents = await vault.open(target.path, candidate)
                return true
              } catch (error) {
                if (error instanceof VaultError && error.kind === 'wrongPassword') return false
                throw error
              }
            }
          })
        }
        return contents ? adopt(target, contents) : null
      })
      if (unreadable === null) return false
      if (unreadable) {
        dialogs.notify({
          title: `${unreadable === 1 ? 'A session' : `${unreadable} sessions`} could not be read`,
          description: 'They are left in the file as they are.',
          color: 'warning'
        })
      }
      return true
    } catch (error) {
      if (error instanceof SwitchCancelled) return false
      report(`Could not open ${target.name}`, error)
      // It opened but couldn't be shown: don't leave it open behind the editor's back.
      if (contents) {
        forget()
        await vault.close().catch(() => {})
      }
      return false
    } finally {
      busy.value = false
    }
  }

  /**
   * Opens a file: a workspace is unlocked, an exported file (JSON or `.aienc`)
   * is imported into the open workspace, or into a new one if none is open.
   */
  async function openPath(target: FileRef): Promise<boolean> {
    const { vault } = useServices()
    try {
      const probe = await vault.probe(target.path)
      if (probe.kind === 'json' || probe.kind === 'envelope') return importFile(target)
      if (probe.kind === 'plainSqlite') throw new InvalidDocumentError(`${target.name} is a database, but not an AI Editor workspace.`)
      // A vault is always whole pages; anything else could be an encrypted file from the original app.
      if (probe.size === 0 || probe.size % VAULT_PAGE_SIZE !== 0) return importFile(target)
    } catch (error) {
      report(`Could not open ${target.name}`, error)
      return false
    }
    return unlock(target)
  }

  async function open(): Promise<boolean> {
    try {
      const target = await useServices().files.pickFile()
      return target ? openPath(target) : false
    } catch (error) {
      report('Could not open the file', error)
      return false
    }
  }

  /** Shows a workspace another window has open, without its password. */
  function openShared(target: OpenWorkspace): Promise<boolean> {
    return unlock({ name: target.name, path: target.path })
  }

  /** Opens or imports a dropped file. Exported files can be imported straight from their contents. */
  async function openDropped(dropped: File): Promise<boolean> {
    const { files, dialogs } = useServices()
    const [target] = await files.droppedPaths([dropped]).catch(() => null) ?? []
    if (target) return openPath(target)
    const bytes = new Uint8Array(await dropped.arrayBuffer())
    if (isExport(bytes, dropped.name)) return importBytes(bytes, dropped.name)
    dialogs.notify({
      title: 'Use Open to open a workspace',
      description: `${dropped.name} can't be opened by dropping it here. Use File › Open workspace instead.`,
      color: 'warning'
    })
    return false
  }

  // ── Importing and exporting ─────────────────────────────────────────

  /** Reads an exported file, asking for its password if it is encrypted. `null` if cancelled. */
  async function readExport(bytes: Uint8Array, name: string): Promise<Workspace | null> {
    const inspected = inspectDocument(bytes)
    if (inspected.kind === 'json') return inspected.workspace
    let unlocked: Workspace | undefined
    const password = await useServices().dialogs.askPassword({
      title: `Unlock ${name}`,
      description: 'This file is encrypted. Enter its password to import its sessions.',
      submitLabel: 'Import',
      verify: async (candidate) => {
        try {
          unlocked = (await decryptDocument(bytes, candidate)).workspace
          return true
        } catch (error) {
          if (error instanceof DecryptionError) return false
          throw error
        }
      }
    })
    return password === null ? null : unlocked ?? null
  }

  /** Adds sessions and snippets to the open workspace, as copies so ids never clash. Archived sessions go to the archive. */
  function merge(imported: Workspace) {
    const copies = imported.sessions.map(session => ({ ...session, id: crypto.randomUUID(), flow: cloneFlow(session.flow) }))
    workspace.addSessions(copies)
    const sidebars: Sidebars = { left: [...workspace.sidebars.left], right: [...workspace.sidebars.right] }
    for (const side of ['left', 'right'] as const) {
      const known = new Set(sidebars[side].map(item => item.kind === 'snippet' ? item.text : `§${item.title}`))
      for (const item of imported.sidebars[side]) {
        if (!known.has(item.kind === 'snippet' ? item.text : `§${item.title}`)) sidebars[side].push({ ...item, id: crypto.randomUUID() })
      }
      workspace.setSidebar(side, sidebars[side])
    }
  }

  async function importBytes(bytes: Uint8Array, name: string): Promise<boolean> {
    const { dialogs } = useServices()
    try {
      const imported = await readExport(bytes, name)
      if (!imported) return false
      if (!file.value) {
        dialogs.notify({ title: `Importing ${name}`, description: 'Choose where to keep the new workspace it goes into.', color: 'info' })
        return create(imported)
      }
      merge(imported)
      const count = imported.sessions.length
      const archived = imported.sessions.filter(isArchived).length
      const where = !archived ? '' : archived === count ? ` ${count === 1 ? 'It is' : 'They are'} in the archive.` : ` ${archived} of them ${archived === 1 ? 'is' : 'are'} in the archive.`
      dialogs.notify({ title: `Imported ${count === 1 ? '1 session' : `${count} sessions`}`, description: `From ${name}.${where}`, color: 'success' })
      return true
    } catch (error) {
      report(`Could not import ${name}`, error)
      return false
    }
  }

  async function importFile(target?: FileRef): Promise<boolean> {
    const { files } = useServices()
    try {
      const picked = target ?? await files.pickFile()
      if (!picked) return false
      return importBytes(await files.read(picked.path), picked.name)
    } catch (error) {
      report('Could not import the file', error)
      return false
    }
  }

  /**
   * Exports sessions to a JSON or encrypted file. All of them means the archived
   * ones too (marked as archived), and the snippet sidebars.
   */
  async function exportSessions(kind: Exclude<DocumentKind, 'vault'>, sessionIds?: string[]): Promise<boolean> {
    const { files, dialogs } = useServices()
    const sessions = sessionIds ? workspace.sessions.filter(session => sessionIds.includes(session.id)) : workspace.sessions
    if (!sessions.length) return false
    const exported: Workspace = { sessions, sidebars: sessionIds ? createSidebars() : workspace.sidebars }
    const suggested = sessions.length === 1 ? sessions[0]!.title : fileName.value || 'sessions'
    let target: FileRef | null
    try {
      target = await files.pickSaveTarget(kind, withExtension(suggested, kind))
    } catch (error) {
      report('Could not export', error)
      return false
    }
    if (!target) return false
    try {
      let bytes: Uint8Array
      if (kind === 'encrypted') {
        const password = await dialogs.askPassword({
          title: 'Encrypt the export',
          description: `Choose a password for ${target.name}. It cannot be recovered if you forget it.`,
          submitLabel: 'Export',
          confirm: true,
          minLength: MIN_PASSWORD_LENGTH
        })
        if (password === null) return false
        bytes = await encodeEncryptedDocument(exported, await createCipher(password))
      } else {
        bytes = encodeJsonDocument(exported)
      }
      await files.write(target, bytes)
      dialogs.notify({ title: `Exported to ${target.name}`, color: 'success' })
      return true
    } catch (error) {
      report(`Could not export to ${target.name}`, error)
      return false
    }
  }

  async function changePassword(): Promise<boolean> {
    const { dialogs, vault } = useServices()
    if (!file.value) return false
    const password = await dialogs.askPassword({
      title: 'Change password',
      description: `${fileName.value} will be re-encrypted with the new password. It cannot be recovered if you forget it.`,
      submitLabel: 'Change password',
      confirm: true,
      minLength: MIN_PASSWORD_LENGTH
    })
    if (password === null) return false
    const changed = await enqueue(async () => {
      try {
        await vault.changePassword(password)
        return true
      } catch (error) {
        report('Could not change the password', error)
        return false
      }
    })
    if (changed) dialogs.notify({ title: 'Password changed', color: 'success' })
    return changed
  }

  return {
    file,
    fileName,
    isOpen,
    apiKeys,
    setApiKey,
    others,
    onRunsChanged: runsChanged.on,
    busy,
    status,
    lastError,
    lastSavedAt,
    listen,
    refreshOthers,
    flush,
    write,
    create,
    open,
    openPath,
    openShared,
    openDropped,
    resume,
    close,
    importFile,
    exportSessions,
    changePassword
  }
})
