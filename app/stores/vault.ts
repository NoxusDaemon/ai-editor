import { useDebounceFn } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'
import { createCipher, DecryptionError } from '~/lib/crypto'
import { decryptDocument, encodeEncryptedDocument, encodeJsonDocument, inspectDocument } from '~/lib/document'
import { cloneFlow } from '~/lib/flow/graph'
import { FILE_VERSION, InvalidDocumentError, parseSession, parseSidebars } from '~/lib/schema'
import { createDefaultSession, createSidebars, isArchived, type Session, type Sidebars, type Workspace } from '~/lib/workspace'
import { errorMessage, useServices } from '~/services/container'
import { withExtension, type DocumentKind, type FileRef } from '~/services/files'
import { VAULT_PAGE_SIZE, VaultError, type VaultContents, type VaultOp } from '~/services/vault'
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

/** What the database holds, as last written: rows compared by their JSON. */
interface Written {
  sessions: Map<string, { position: number, data: string }>
  meta: Map<string, string>
}

interface Snapshot {
  sessions: { id: string, position: number, data: string }[]
  meta: Map<string, string>
}

const emptyWritten = (): Written => ({ sessions: new Map(), meta: new Map() })

/** The API keys a workspace holds, ignoring anything that isn't a key for a server. */
function parseApiKeys(stored: string | undefined): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(stored ?? '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== ''))
  } catch {
    return {}
  }
}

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
 * The open workspace: an encrypted database file, picked or dropped every time
 * the app starts. Every change is written into it as it happens, so there is
 * nothing to save and nothing to lose in a crash. Exported files (JSON or
 * `.aienc`) can be imported as sessions, and sessions exported to them.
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

  function setApiKey(server: string, key: string) {
    const others = Object.entries(apiKeys.value).filter(([address]) => address !== server)
    apiKeys.value = Object.fromEntries(key ? [...others, [server, key]] : others)
  }

  let written = emptyWritten()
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

  function diff(next: Snapshot): VaultOp[] {
    const ops: VaultOp[] = []
    for (const { id, position, data } of next.sessions) {
      const before = written.sessions.get(id)
      if (before?.data !== data || before.position !== position) ops.push({ op: 'putSession', id, position, data })
    }
    const ids = new Set(next.sessions.map(session => session.id))
    for (const id of written.sessions.keys()) {
      if (!ids.has(id)) ops.push({ op: 'deleteSession', id })
    }
    for (const [key, value] of next.meta) {
      if (written.meta.get(key) !== value) ops.push({ op: 'putMeta', key, value })
    }
    return ops
  }

  function remember(next: Snapshot) {
    written = {
      sessions: new Map(next.sessions.map(({ id, position, data }) => [id, { position, data }])),
      meta: new Map(next.meta)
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
      const next = snapshot()
      const ops = diff(next)
      if (!ops.length) return true
      const failedBefore = status.value === 'error'
      status.value = 'saving'
      try {
        await useServices().vault.write(ops)
        remember(next)
        status.value = 'idle'
        lastError.value = null
        lastSavedAt.value = new Date()
        return true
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

  // ── Opening, creating and closing ───────────────────────────────────

  /** Shows a workspace's contents. Sessions that can't be read are left in the file untouched. */
  function adopt(target: FileRef, contents: VaultContents): number {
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
    file.value = target
    status.value = 'idle'
    lastError.value = null
    lastSavedAt.value = null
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
    status.value = 'idle'
    lastError.value = null
    apiKeys.value = {}
    workspace.restore({ sessions: [], sidebars: createSidebars() })
  }

  /** Closes the workspace, back to the start screen. `false` if the user kept it open. */
  async function close(): Promise<boolean> {
    if (!file.value) return true
    if (!await settle()) return false
    forget()
    await enqueue(async () => {
      await useServices().vault.close().catch(error => report('Could not close the workspace cleanly', error))
      return true
    })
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
        await vault.create(target.path, password)
        adopt(target, { meta: {}, sessions: [], memories: [] })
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
   * Picks up the workspace that was open before the page reloaded: it is still
   * open (and unlocked) in the app, which would otherwise refuse to open it again.
   */
  async function resume(): Promise<boolean> {
    if (file.value) return true
    busy.value = true
    try {
      const resumed = await useServices().vault.resume()
      if (!resumed) return false
      adopt({ path: resumed.path, name: resumed.path.split(/[\\/]/).pop() || resumed.path }, resumed.contents)
      return true
    } catch (error) {
      report('Could not reopen the workspace', error)
      return false
    } finally {
      busy.value = false
    }
  }

  /** Asks for the password and opens the workspace at `target`. */
  async function unlock(target: FileRef): Promise<boolean> {
    const { dialogs, vault } = useServices()
    if (target.path === file.value?.path) return true
    let contents: VaultContents | undefined
    busy.value = true
    try {
      const unreadable = await switchTo(async () => {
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
    busy,
    status,
    lastError,
    lastSavedAt,
    flush,
    write,
    create,
    open,
    openPath,
    openDropped,
    resume,
    close,
    importFile,
    exportSessions,
    changePassword
  }
})
