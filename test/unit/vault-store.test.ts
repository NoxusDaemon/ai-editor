import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { createCipher, cryptoSettings } from '~/lib/crypto'
import { decryptDocument, encodeEncryptedDocument, encodeJsonDocument, inspectDocument } from '~/lib/document'
import { FILE_VERSION } from '~/lib/schema'
import { createDefaultSession, createSidebars, createSnippet, type Session, type Workspace } from '~/lib/workspace'
import { useVaultStore, WRITE_DELAY_MS, WRITE_RETRY_MS } from '~/stores/vault'
import { useWorkspaceStore } from '~/stores/workspace'
import { createFakeServices } from './fakes'

function setup() {
  const services = createFakeServices()
  return { ...services, store: useVaultStore(), workspace: useWorkspaceStore() }
}

const row = (session: Session, position: number) => ({ id: session.id, position, data: JSON.stringify(session) })

/** A vault on the fake disk holding `sessions`, and the File menu pointed at it. */
function seedVault(services: ReturnType<typeof setup>, sessions: Session[], password = 'correct horse', meta: Record<string, string> = {}) {
  services.vault.seed('C:/work.aivault', password, { meta: { format: String(FILE_VERSION), ...meta }, sessions: sessions.map(row) })
  services.files.nextOpen = 'C:/work.aivault'
}

const exported = (title = 'Exported'): Workspace => ({
  sessions: [createDefaultSession(title)],
  sidebars: { left: [createSnippet('shared snippet')], right: [] }
})

describe('vault store', () => {
  beforeAll(() => {
    cryptoSettings.iterations = 1_000
  })

  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('creates an encrypted workspace and writes every change into it without saving', async () => {
    vi.useFakeTimers()
    const services = setup()
    const { store, workspace, vault, files, answerPasswords } = services
    files.nextSave = 'C:/new.aivault'
    answerPasswords('a long password')

    expect(await store.create()).toBe(true)
    expect(services.dialogs.askPassword).toHaveBeenCalledWith(expect.objectContaining({ confirm: true, minLength: 8 }))
    expect(store).toMatchObject({ isOpen: true, fileName: 'new.aivault', status: 'idle' })
    expect(vault.vaults.get('C:/new.aivault')!.password).toBe('a long password')
    expect(vault.storedSessions().map(s => s.title)).toEqual(['Session 1'])

    workspace.renameSession(workspace.activeId, 'Renamed')
    await nextTick()
    expect(vault.storedSessions()[0].title).toBe('Session 1')
    await vi.advanceTimersByTimeAsync(WRITE_DELAY_MS)
    expect(vault.storedSessions()[0].title).toBe('Renamed')
    expect(store.lastSavedAt).not.toBeNull()
  })

  it('only writes the sessions that changed', async () => {
    const services = setup()
    const sessions = [createDefaultSession('A'), createDefaultSession('B')]
    seedVault(services, sessions)
    services.answerPasswords('correct horse')
    await services.store.open()
    // Opening rewrites no sessions, only settings the file didn't have yet.
    await services.store.flush()
    expect(services.vault.batches.flat().map(op => op.op)).toEqual(['putMeta', 'putMeta'])
    services.vault.batches = []

    services.workspace.renameSession(sessions[1]!.id, 'B2')
    await services.store.flush()
    await services.store.flush()

    expect(services.vault.batches).toHaveLength(1)
    expect(services.vault.batches[0]).toEqual([expect.objectContaining({ op: 'putSession', id: sessions[1]!.id })])
  })

  it('opens a workspace after a wrong password, with its sessions in order, the active one and the snippets', async () => {
    const services = setup()
    const { store, workspace, answerPasswords } = services
    const sessions = [createDefaultSession('First'), createDefaultSession('Second')]
    const sidebars = { left: [createSnippet('hello')], right: [] }
    seedVault(services, sessions, 'correct horse', { activeId: sessions[1]!.id, sidebars: JSON.stringify(sidebars) })
    answerPasswords('wrong', 'correct horse')

    expect(await store.open()).toBe(true)
    expect(workspace.sessions.map(s => s.title)).toEqual(['First', 'Second'])
    expect(workspace.activeId).toBe(sessions[1]!.id)
    expect(workspace.sidebars.left[0]).toMatchObject({ text: 'hello' })
    expect(store.fileName).toBe('work.aivault')
  })

  it('picks the open workspace up again after the page reloads, without asking for the password', async () => {
    const services = setup()
    const sessions = [createDefaultSession('First'), createDefaultSession('Second')]
    seedVault(services, sessions, 'correct horse', { activeId: sessions[1]!.id })
    services.answerPasswords('correct horse')
    await useVaultStore().open()

    // A reload starts the page over; the app still holds the workspace open.
    setActivePinia(createPinia())
    const store = useVaultStore()
    const workspace = useWorkspaceStore()
    expect(store.isOpen).toBe(false)

    expect(await store.resume()).toBe(true)
    expect(store.fileName).toBe('work.aivault')
    expect(workspace.sessions.map(s => s.title)).toEqual(['First', 'Second'])
    expect(workspace.activeId).toBe(sessions[1]!.id)
    expect(services.dialogs.askPassword).toHaveBeenCalledTimes(1)
  })

  it('has nothing to pick up when no workspace was open', async () => {
    const { store } = setup()
    expect(await store.resume()).toBe(false)
    expect(store.isOpen).toBe(false)
  })

  it('stays on the start screen when the password prompt is cancelled', async () => {
    const services = setup()
    seedVault(services, [createDefaultSession('A')])

    expect(await services.store.open()).toBe(false)
    expect(services.store.isOpen).toBe(false)
  })

  it('leaves sessions it cannot read in the file untouched', async () => {
    const services = setup()
    const good = createDefaultSession('Good')
    services.vault.seed('C:/work.aivault', 'pw', {
      meta: { format: String(FILE_VERSION) },
      sessions: [row(good, 0), { id: 'broken', position: 1, data: '{"title": 42}' }]
    })
    services.files.nextOpen = 'C:/work.aivault'
    services.answerPasswords('pw')

    await services.store.open()
    services.workspace.renameSession(good.id, 'Edited')
    await services.store.flush()

    expect(services.workspace.sessions.map(s => s.title)).toEqual(['Edited'])
    expect(services.dialogs.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'A session could not be read' }))
    expect(services.vault.vaults.get('C:/work.aivault')!.sessions.get('broken')!.data).toBe('{"title": 42}')
  })

  it('refuses a workspace from a newer version', async () => {
    const services = setup()
    seedVault(services, [createDefaultSession('A')], 'pw', { format: String(FILE_VERSION + 1) })
    services.answerPasswords('pw')

    expect(await services.store.open()).toBe(false)
    expect(services.store.isOpen).toBe(false)
    expect(services.vault.openPath).toBeNull()
    expect(services.dialogs.notify).toHaveBeenCalledWith(expect.objectContaining({ color: 'error', description: expect.stringContaining('newer version') }))
  })

  it('removes a deleted session from the file', async () => {
    const services = setup()
    const sessions = [createDefaultSession('Keep'), createDefaultSession('Drop')]
    seedVault(services, sessions)
    services.answerPasswords('correct horse')
    await services.store.open()

    services.workspace.deleteSession(sessions[1]!.id)
    await services.store.flush()

    expect(services.vault.storedSessions().map(s => s.title)).toEqual(['Keep'])
  })

  it('keeps an archived session in the file, with its runs, until it is deleted', async () => {
    const services = setup()
    const sessions = [createDefaultSession('Keep'), createDefaultSession('Archive')]
    const stored = () => services.vault.vaults.get('C:/work.aivault')!
    seedVault(services, sessions)
    services.answerPasswords('correct horse')
    await services.store.open()
    await services.store.write([{ op: 'putRun', id: 'run-1', sessionId: sessions[1]!.id, startedAt: 1, summary: '{}', data: '{}' }])

    services.workspace.archiveSession(sessions[1]!.id)
    await services.store.flush()
    expect(services.vault.storedSessions().map(s => [s.title, typeof s.archivedAt])).toEqual([['Keep', 'undefined'], ['Archive', 'number']])
    expect(stored().runs.size).toBe(1)

    // Opening the workspace again keeps it in the archive.
    await services.store.close()
    services.files.nextOpen = 'C:/work.aivault'
    expect(await services.store.open()).toBe(true)
    expect(services.workspace.openSessions.map(s => s.title)).toEqual(['Keep'])
    expect(services.workspace.archivedSessions.map(s => s.title)).toEqual(['Archive'])

    services.workspace.deleteSession(sessions[1]!.id)
    await services.store.flush()
    expect(services.vault.storedSessions().map(s => s.title)).toEqual(['Keep'])
    expect(stored().runs.size).toBe(0)
  })

  it('reports a failed write once and tries again', async () => {
    vi.useFakeTimers()
    const services = setup()
    seedVault(services, [createDefaultSession('A')])
    services.answerPasswords('correct horse')
    await services.store.open()
    services.vault.failWrites = true

    services.workspace.renameSession(services.workspace.activeId, 'B')
    expect(await services.store.flush()).toBe(false)
    expect(services.store.status).toBe('error')
    await vi.advanceTimersByTimeAsync(WRITE_RETRY_MS)
    expect(services.dialogs.notify).toHaveBeenCalledTimes(1)

    services.vault.failWrites = false
    await vi.advanceTimersByTimeAsync(WRITE_RETRY_MS)
    expect(services.store.status).toBe('idle')
    expect(services.vault.storedSessions()[0].title).toBe('B')
  })

  it('writes the last changes when closing, and asks before closing without them', async () => {
    const services = setup()
    seedVault(services, [createDefaultSession('A')])
    services.answerPasswords('correct horse')
    await services.store.open()

    services.workspace.renameSession(services.workspace.activeId, 'Last edit')
    expect(await services.store.close()).toBe(true)
    expect(services.vault.storedSessions('C:/work.aivault')[0].title).toBe('Last edit')
    expect(services.store.isOpen).toBe(false)
    expect(services.vault.openPath).toBeNull()

    services.answerPasswords('correct horse')
    await services.store.open()
    services.vault.failWrites = true
    services.workspace.renameSession(services.workspace.activeId, 'Lost')
    services.dialogs.confirm.mockResolvedValueOnce(false)
    expect(await services.store.close()).toBe(false)
    expect(services.store.isOpen).toBe(true)
  })

  it('never writes one workspace into another while switching', async () => {
    const services = setup()
    const a = createDefaultSession('In A')
    seedVault(services, [a])
    services.vault.seed('C:/b.aivault', 'pw', { meta: { format: String(FILE_VERSION) }, sessions: [row(createDefaultSession('In B'), 0)] })
    services.answerPasswords('correct horse')
    await services.store.open()

    services.files.nextOpen = 'C:/b.aivault'
    services.dialogs.askPassword.mockImplementation(async (request) => {
      await request.verify!('pw')
      // An edit (e.g. a streamed reply) lands while the other workspace is already open underneath.
      services.workspace.renameSession(a.id, 'Late edit')
      await services.store.flush()
      return 'pw'
    })
    await services.store.open()
    await services.store.flush()

    expect(services.vault.storedSessions('C:/b.aivault').map(s => s.title)).toEqual(['In B'])
    expect(services.workspace.sessions.map(s => s.title)).toEqual(['In B'])
  })

  it('imports an exported file as new sessions, with fresh ids and its snippets', async () => {
    const services = setup()
    seedVault(services, [createDefaultSession('Existing')])
    services.answerPasswords('correct horse')
    await services.store.open()
    const file = exported()
    services.files.disk.set('C:/export.json', encodeJsonDocument(file))

    expect(await services.store.importFile({ name: 'export.json', path: 'C:/export.json' })).toBe(true)
    await services.store.flush()

    expect(services.workspace.sessions.map(s => s.title)).toEqual(['Existing', 'Exported'])
    expect(services.workspace.sessions[1]!.id).not.toBe(file.sessions[0]!.id)
    expect(services.workspace.activeId).toBe(services.workspace.sessions[1]!.id)
    expect(services.workspace.sidebars.left.map(item => item.kind === 'snippet' && item.text)).toEqual(['shared snippet'])
    expect(services.vault.storedSessions().map(s => s.title)).toEqual(['Existing', 'Exported'])
  })

  it('imports an encrypted export after asking for its password', async () => {
    const services = setup()
    seedVault(services, [createDefaultSession('Existing')])
    services.answerPasswords('correct horse')
    await services.store.open()
    services.files.disk.set('C:/export.aienc', await encodeEncryptedDocument(exported('Secret'), await createCipher('export pw')))
    services.files.nextOpen = 'C:/export.aienc'
    services.answerPasswords('nope', 'export pw')

    expect(await services.store.open()).toBe(true)
    expect(services.workspace.sessions.map(s => s.title)).toEqual(['Existing', 'Secret'])
    expect(services.store.fileName).toBe('work.aivault')
  })

  it('puts an import into a new workspace when none is open', async () => {
    const services = setup()
    services.files.disk.set('C:/export.json', encodeJsonDocument(exported()))
    services.files.nextOpen = 'C:/export.json'
    services.files.nextSave = 'C:/imported.aivault'
    services.answerPasswords('a long password')

    expect(await services.store.open()).toBe(true)
    expect(services.store.fileName).toBe('imported.aivault')
    expect(services.vault.storedSessions().map(s => s.title)).toEqual(['Exported'])
  })

  it('opens a dropped workspace in place when the webview reports where it is', async () => {
    const services = setup()
    seedVault(services, [createDefaultSession('Dropped')])
    services.files.nextDropped = ['C:/work.aivault']
    services.answerPasswords('correct horse')

    expect(await services.store.openDropped(new File([new Uint8Array(4096)], 'work.aivault'))).toBe(true)
    expect(services.workspace.sessions[0]!.title).toBe('Dropped')
  })

  it('imports a dropped export from its contents, and explains when a dropped workspace can\'t be opened', async () => {
    const services = setup()
    seedVault(services, [createDefaultSession('Existing')])
    services.answerPasswords('correct horse')
    await services.store.open()

    const json = new File([encodeJsonDocument(exported())], 'export.json')
    expect(await services.store.openDropped(json)).toBe(true)
    expect(services.workspace.sessions).toHaveLength(2)

    expect(await services.store.openDropped(new File([new Uint8Array(4096).fill(7)], 'other.aivault'))).toBe(false)
    expect(services.dialogs.notify).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Use Open to open a workspace' }))
  })

  it('exports the current session as JSON, and everything encrypted', async () => {
    const services = setup()
    const sessions = [createDefaultSession('One'), createDefaultSession('Two')]
    seedVault(services, sessions, 'correct horse', { sidebars: JSON.stringify({ left: [createSnippet('kept')], right: [] }) })
    services.answerPasswords('correct horse')
    await services.store.open()

    services.files.nextSave = 'C:/one.json'
    expect(await services.store.exportSessions('json', [sessions[0]!.id])).toBe(true)
    const json = inspectDocument(services.files.disk.get('C:/one.json')!)
    expect(json.kind === 'json' && json.workspace.sessions.map(s => s.title)).toEqual(['One'])

    services.files.nextSave = 'C:/all.aienc'
    services.answerPasswords('export password')
    expect(await services.store.exportSessions('encrypted')).toBe(true)
    const { workspace } = await decryptDocument(services.files.disk.get('C:/all.aienc')!, 'export password')
    expect(workspace.sessions.map(s => s.title)).toEqual(['One', 'Two'])
    expect(workspace.sidebars.left).toHaveLength(1)
  })

  it('exports archived sessions with all of them, and imports them into the archive', async () => {
    const services = setup()
    const archived = { ...createDefaultSession('Archived'), archivedAt: 1 }
    seedVault(services, [createDefaultSession('Open'), archived])
    services.answerPasswords('correct horse')
    await services.store.open()

    services.files.nextSave = 'C:/all.json'
    expect(await services.store.exportSessions('json')).toBe(true)
    const all = inspectDocument(services.files.disk.get('C:/all.json')!)
    expect(all.kind === 'json' && all.workspace.sessions.map(s => [s.title, s.archivedAt])).toEqual([['Open', undefined], ['Archived', 1]])

    expect(await services.store.importFile({ name: 'all.json', path: 'C:/all.json' })).toBe(true)
    expect(services.workspace.openSessions.map(s => s.title)).toEqual(['Open', 'Open'])
    expect(services.workspace.archivedSessions.map(s => s.title)).toEqual(['Archived', 'Archived'])
    expect(services.workspace.activeId).toBe(services.workspace.openSessions[1]!.id)
    expect(services.dialogs.notify).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Imported 2 sessions', description: 'From all.json. 1 of them is in the archive.' }))

    // A file holding only archived sessions leaves the tabs as they are.
    services.files.nextSave = 'C:/archived.json'
    expect(await services.store.exportSessions('json', [archived.id])).toBe(true)
    const shown = services.workspace.activeId
    expect(await services.store.importFile({ name: 'archived.json', path: 'C:/archived.json' })).toBe(true)
    expect(services.workspace.activeId).toBe(shown)
    expect(services.workspace.archivedSessions).toHaveLength(3)
    expect(services.dialogs.notify).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Imported 1 session', description: 'From archived.json. It is in the archive.' }))
  })

  it('changes the password', async () => {
    const services = setup()
    seedVault(services, [createDefaultSession('A')])
    services.answerPasswords('correct horse')
    await services.store.open()
    services.answerPasswords('new password!')

    expect(await services.store.changePassword()).toBe(true)
    expect(services.vault.vaults.get('C:/work.aivault')!.password).toBe('new password!')
  })

  it('does not ask for a file it is already showing', async () => {
    const services = setup()
    seedVault(services, [createDefaultSession('A')])
    services.answerPasswords('correct horse')
    await services.store.open()
    services.dialogs.askPassword.mockClear()

    expect(await services.store.openPath({ name: 'work.aivault', path: 'C:/work.aivault' })).toBe(true)
    expect(services.dialogs.askPassword).not.toHaveBeenCalled()
  })

  it('keeps API keys in the workspace, by server, and never in exports', async () => {
    vi.useFakeTimers()
    const services = setup()
    const { store, vault, files } = services
    seedVault(services, [createDefaultSession('A')], 'correct horse', { apiKeys: JSON.stringify({ 'https://old.example/v1': 'sk-old', 'broken': 7 }) })
    services.answerPasswords('correct horse')
    await store.open()
    expect(store.apiKeys).toEqual({ 'https://old.example/v1': 'sk-old' })

    store.setApiKey('https://api.example.com/v1', 'sk-secret')
    store.setApiKey('https://old.example/v1', '')
    await vi.advanceTimersByTimeAsync(WRITE_DELAY_MS)
    expect(JSON.parse(vault.vaults.get('C:/work.aivault')!.meta.get('apiKeys')!)).toEqual({ 'https://api.example.com/v1': 'sk-secret' })

    files.nextSave = 'C:/all.json'
    await store.exportSessions('json')
    expect(new TextDecoder().decode(files.disk.get('C:/all.json'))).not.toContain('sk-secret')

    await store.close()
    expect(store.apiKeys).toEqual({})
  })

  it('starts with nothing open, and closing returns to that', async () => {
    const services = setup()
    expect(services.store.isOpen).toBe(false)
    seedVault(services, [createDefaultSession('A')])
    services.answerPasswords('correct horse')
    await services.store.open()
    await services.store.close()
    expect(services.store.isOpen).toBe(false)
    expect(services.workspace.sessions.map(s => s.title)).toEqual(['Session 1'])
    expect(createSidebars()).toEqual(services.workspace.sidebars)
  })
})
