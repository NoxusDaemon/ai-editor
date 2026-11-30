import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FILE_VERSION } from '~/lib/schema'
import { createDefaultSession, createSidebars, createSnippet, type Session } from '~/lib/workspace'
import { useFlowRunStore } from '~/stores/flowRun'
import { useVaultStore } from '~/stores/vault'
import { useWorkspaceStore } from '~/stores/workspace'
import { createFakeServices } from './fakes'

const PATH = 'C:/shared.aivault'

const row = (session: Session, position: number) => ({ id: session.id, position, data: JSON.stringify(session) })

/**
 * A workspace another window already shows, opened here too. `there` writes
 * as that window would: a whole session row, as it has it.
 */
async function sharedWorkspace(sessions = [createDefaultSession('A'), createDefaultSession('B')]) {
  const services = createFakeServices()
  services.vault.seed(PATH, 'password', { meta: { format: String(FILE_VERSION) }, sessions: sessions.map(row) })
  services.vault.openElsewhere(PATH)
  services.files.nextOpen = PATH
  const store = useVaultStore()
  const workspace = useWorkspaceStore()
  await store.listen()
  expect(await store.open()).toBe(true)
  await store.flush()
  /** What the other window shows of a session: as stored. */
  const stored = (id: string): Session => services.vault.storedSessions().find(s => s.id === id)
  const there = {
    put: (session: Session, position = sessions.findIndex(s => s.id === session.id)) =>
      services.vault.writeAs(PATH, [{ op: 'putSession', id: session.id, position, data: JSON.stringify(session) }]),
    edit: (id: string, change: (session: Session) => void) => {
      const session = stored(id)
      change(session)
      return there.put(session, services.vault.vaults.get(PATH)!.sessions.get(id)!.position)
    },
    delete: (id: string) => services.vault.writeAs(PATH, [{ op: 'deleteSession', id }])
  }
  return { ...services, store, workspace, sessions, stored, there }
}

describe('a workspace shown in two windows', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('opens without its password when another window has it open, and lists the other workspaces', async () => {
    const services = createFakeServices()
    services.vault.seed(PATH, 'password', { meta: { format: String(FILE_VERSION) }, sessions: [row(createDefaultSession('Shared'), 0)] })
    services.vault.seed('C:/other.aivault', 'pw', { meta: { format: String(FILE_VERSION) } })
    services.vault.openElsewhere(PATH)
    services.vault.openElsewhere('C:/other.aivault', 'window-2')
    const store = useVaultStore()
    await store.listen()
    expect(store.others.map(o => o.name)).toEqual(['shared.aivault', 'other.aivault'])

    expect(await store.openShared(store.others[0]!)).toBe(true)
    expect(services.dialogs.askPassword).not.toHaveBeenCalled()
    expect(useWorkspaceStore().activeSession.title).toBe('Shared')
    await vi.waitFor(() => expect(store.others.map(o => o.name)).toEqual(['other.aivault']))

    // Closing here leaves it open in the other window.
    await store.close()
    expect(services.vault.vaults.get(PATH)!.open?.windows.has('window-1')).toBe(true)
  })

  it('shows another window\'s changes, merged with changes here not yet written', async () => {
    const { store, workspace, sessions, there, stored } = await sharedWorkspace()
    const [a] = sessions
    const segmentA = workspace.findSession(a!.id)!.flow.nodes.find(n => n.kind === 'segment')!

    workspace.renameSession(a!.id, 'Renamed here')
    there.edit(a!.id, (session) => {
      session.flow.settings.system = 'Set there'
    })
    await store.flush()

    const shown = workspace.findSession(a!.id)!
    expect(shown.title).toBe('Renamed here')
    expect(shown.flow.settings.system).toBe('Set there')
    // Edited in place: the node objects editors show are the same.
    expect(shown.flow.nodes.find(n => n.kind === 'segment')).toBe(segmentA)
    expect(stored(a!.id)).toMatchObject({ title: 'Renamed here', flow: { settings: { system: 'Set there' } } })
  })

  it('merges and writes again when another window wrote the same session first', async () => {
    const { store, workspace, vault, sessions, there, stored, dialogs } = await sharedWorkspace()
    const [a] = sessions
    // Their write is on its way when this window writes.
    vault.hold()
    there.edit(a!.id, (session) => {
      session.flow.settings.temperature = 0.2
    })
    workspace.updateFlowSettings(a!.id, { system: 'Mine' })
    expect(await store.flush()).toBe(true)

    expect(stored(a!.id).flow.settings).toMatchObject({ system: 'Mine', temperature: 0.2 })
    expect(workspace.findSession(a!.id)!.flow.settings.temperature).toBe(0.2)
    // Hearing of it afterwards changes nothing.
    vault.release()
    await store.flush()
    expect(workspace.findSession(a!.id)!.flow.settings).toMatchObject({ system: 'Mine', temperature: 0.2 })
    expect(dialogs.notify).not.toHaveBeenCalled()
  })

  it('keeps this window\'s version as a copy when both changed the same thing', async () => {
    const { store, workspace, sessions, there, stored, dialogs } = await sharedWorkspace()
    const [a, b] = sessions
    workspace.updateFlowSettings(a!.id, { system: 'Mine' })
    there.edit(a!.id, (session) => {
      session.flow.settings.system = 'Theirs'
    })
    await store.flush()

    expect(workspace.findSession(a!.id)!.flow.settings.system).toBe('Theirs')
    expect(workspace.sessions.map(s => s.title)).toEqual(['A', 'A (this window\'s version)', 'B'])
    expect(workspace.sessions[1]!.flow.settings.system).toBe('Mine')
    expect(workspace.sessions[2]!.id).toBe(b!.id)
    expect(dialogs.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'A was changed in another window at the same time', color: 'warning' }))
    expect(stored(a!.id).flow.settings.system).toBe('Theirs')
    expect(stored(workspace.sessions[1]!.id).flow.settings.system).toBe('Mine')
  })

  it('never undoes another window\'s change', async () => {
    const { store, workspace, sessions, there } = await sharedWorkspace()
    const [a] = sessions
    workspace.updateFlowSettings(a!.id, { system: 'Mine' })
    await store.flush()
    there.edit(a!.id, (session) => {
      session.flow.nodes.find(n => n.kind === 'start')!.title = 'Begin'
    })
    await store.flush()
    const start = () => workspace.findSession(a!.id)!.flow.nodes.find(n => n.kind === 'start')!

    expect(start().title).toBe('Begin')
    expect(workspace.undo(a!.id)).toBe(true)
    expect(workspace.findSession(a!.id)!.flow.settings.system).toBe('')
    expect(start().title).toBe('Begin')
    workspace.redo(a!.id)
    expect(workspace.findSession(a!.id)!.flow.settings.system).toBe('Mine')
    expect(start().title).toBe('Begin')
  })

  it('adds and removes tabs as another window does, keeping the tab shown here', async () => {
    const { store, workspace, vault, sessions, there } = await sharedWorkspace()
    const [a, b] = sessions
    workspace.select(b!.id)
    const added = createDefaultSession('Added there')
    there.put(added, 2)
    vault.writeAs(PATH, [{ op: 'putMeta', key: 'activeId', value: added.id }])
    await store.flush()
    expect(workspace.sessions.map(s => s.title)).toEqual(['A', 'B', 'Added there'])
    expect(workspace.activeId).toBe(b!.id)

    // Archived there: archived here; deleted there: gone here, and the tab shown moves on.
    there.edit(a!.id, (session) => {
      session.archivedAt = 1
    })
    there.delete(b!.id)
    await store.flush()
    expect(workspace.openSessions.map(s => s.title)).toEqual(['Added there'])
    expect(workspace.archivedSessions.map(s => s.title)).toEqual(['A'])
    expect(workspace.activeId).toBe(added.id)
    // Nothing went back to the other window.
    expect(vault.storedSessions().map(s => s.title)).toEqual(['A', 'Added there'])
  })

  it('keeps a session deleted in another window if it was changed here', async () => {
    const { store, workspace, sessions, there, stored, dialogs } = await sharedWorkspace()
    const [a] = sessions
    workspace.renameSession(a!.id, 'Still editing')
    there.delete(a!.id)
    await store.flush()
    expect(workspace.findSession(a!.id)!.title).toBe('Still editing')
    expect(stored(a!.id).title).toBe('Still editing')
    expect(dialogs.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Still editing was deleted in another window' }))
  })

  it('merges snippets, and keeps the tab shown and API keys apart from what is this window\'s own', async () => {
    const { store, workspace, vault } = await sharedWorkspace()
    workspace.setSidebar('left', [createSnippet('mine')])
    const theirs = { ...createSidebars(), right: [createSnippet('theirs')] }
    vault.writeAs(PATH, [
      { op: 'putMeta', key: 'sidebars', value: JSON.stringify(theirs) },
      { op: 'putMeta', key: 'apiKeys', value: JSON.stringify({ 'https://api.example.com/v1': 'sk-there' }) }
    ])
    await store.flush()
    expect(workspace.sidebars.left.map(i => i.kind === 'snippet' && i.text)).toEqual(['mine'])
    expect(workspace.sidebars.right.map(i => i.kind === 'snippet' && i.text)).toEqual(['theirs'])
    expect(store.apiKeys).toEqual({ 'https://api.example.com/v1': 'sk-there' })
    const stored = JSON.parse(vault.vaults.get(PATH)!.meta.get('sidebars')!)
    expect([stored.left.length, stored.right.length]).toEqual([1, 1])
  })

  it('lists runs another window saved', async () => {
    const { vault, sessions } = await sharedWorkspace()
    const [a] = sessions
    const flowRun = useFlowRunStore()
    expect(await flowRun.loadHistory(a!.id)).toEqual([])
    vault.writeAs(PATH, [{ op: 'putRun', id: 'r1', sessionId: a!.id, startedAt: 1, summary: JSON.stringify({ status: 'done', startedAt: 1, input: '', output: '', steps: 0 }), data: '{}' }])
    await vi.waitFor(() => expect(flowRun.history[a!.id]?.map(run => run.id)).toEqual(['r1']))
  })
})
