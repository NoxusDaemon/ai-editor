import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FILE_VERSION } from '~/lib/schema'
import { createDefaultSession, createSection, createSidebars, createSnippet, type Session, type SnippetItem } from '~/lib/workspace'
import { useFlowRunStore } from '~/stores/flowRun'
import { useTransferStore } from '~/stores/transfer'
import { useVaultStore } from '~/stores/vault'
import { useWorkspaceStore } from '~/stores/workspace'
import { createFakeServices } from './fakes'

const HERE = 'C:/here.aivault'
const THERE = 'C:/there.aivault'
const TARGET = { path: THERE, name: 'there.aivault', windows: 1 }

const row = (session: Session, position: number) => ({ id: session.id, position, data: JSON.stringify(session) })
const texts = (items: SnippetItem[]) => items.map(item => item.kind === 'snippet' ? item.text : `# ${item.title}`)

/** This window shows HERE; another window shows THERE. */
async function twoWorkspaces(sessions: Session[], sidebars = createSidebars()) {
  const services = createFakeServices()
  services.vault.seed(HERE, 'pw', { meta: { format: String(FILE_VERSION), sidebars: JSON.stringify(sidebars) }, sessions: sessions.map(row) })
  services.vault.seed(THERE, 'pw', { meta: { format: String(FILE_VERSION) }, sessions: [row(createDefaultSession('Already there'), 0)] })
  services.vault.openElsewhere(THERE)
  services.files.nextOpen = HERE
  services.answerPasswords('pw')
  const store = useVaultStore()
  await store.listen()
  await store.open()
  await store.flush()
  // A saved run of the first session.
  await store.write([{ op: 'putRun', id: 'run-1', sessionId: sessions[0]!.id, startedAt: 1, summary: '{}', data: '{"id":"run-1"}' }])
  return { ...services, store, workspace: useWorkspaceStore(), transfer: useTransferStore() }
}

describe('transfer store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('copies a session to a workspace open in another window, with its runs, under new ids', async () => {
    const original = createDefaultSession('Keep me')
    const { transfer, vault, workspace, dialogs } = await twoWorkspaces([original, createDefaultSession('Other')])

    expect(await transfer.sendSessions([original.id], TARGET, 'copy')).toBe(true)

    const there = vault.storedSessions(THERE)
    expect(there.map(s => s.title)).toEqual(['Already there', 'Keep me'])
    const copy = there[1]
    expect(copy.id).not.toBe(original.id)
    expect(copy.flow).toEqual(JSON.parse(JSON.stringify(original.flow)))
    const runs = [...vault.vaults.get(THERE)!.runs.values()]
    expect(runs).toEqual([expect.objectContaining({ sessionId: copy.id, data: '{"id":"run-1"}' })])
    expect(runs[0]!.id).not.toBe('run-1')
    // The original stays, with its run.
    expect(workspace.findSession(original.id)).toBeDefined()
    expect(vault.vaults.get(HERE)!.runs.has('run-1')).toBe(true)
    expect(dialogs.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Copied Keep me to there.aivault', color: 'success' }))
  })

  it('moves a session: deleted here, with its runs, once the copy is there; an archived one lands in the archive', async () => {
    const moved = { ...createDefaultSession('Old work'), archivedAt: 5 }
    const { transfer, vault, workspace, store, dialogs } = await twoWorkspaces([moved, createDefaultSession('Stays')])

    expect(await transfer.sendSessions([moved.id], TARGET, 'move')).toBe(true)
    await store.flush()

    expect(vault.storedSessions(THERE)[1]).toMatchObject({ title: 'Old work', archivedAt: 5 })
    expect(workspace.findSession(moved.id)).toBeUndefined()
    expect(vault.storedSessions(HERE).map(s => s.title)).toEqual(['Stays'])
    expect(vault.vaults.get(HERE)!.runs.size).toBe(0)
    expect(vault.vaults.get(THERE)!.runs.size).toBe(1)
    expect(dialogs.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Moved Old work to there.aivault', description: 'It is in its archive.' }))
  })

  it('copies but won\'t move a running session, and keeps the original when the copy fails', async () => {
    const session = createDefaultSession('Busy')
    const { transfer, vault, workspace, dialogs } = await twoWorkspaces([session])
    vi.spyOn(useFlowRunStore(), 'isRunning').mockReturnValue(true)

    expect(await transfer.sendSessions([session.id], TARGET, 'move')).toBe(false)
    expect(dialogs.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Busy is running' }))
    expect(vault.storedSessions(THERE)).toHaveLength(1)

    vault.failWrites = true
    expect(await transfer.sendSessions([session.id], TARGET, 'copy')).toBe(false)
    expect(workspace.findSession(session.id)).toBeDefined()
    expect(dialogs.notify).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Could not copy Busy to there.aivault', color: 'error' }))
  })

  it('moves a section with its snippets into the other workspace\'s snippets, under the heading of the same name', async () => {
    const tone = createSection('Tone')
    const sidebars = { left: [createSnippet('loose'), tone, createSnippet('polite'), createSnippet('terse')], right: [] }
    const { transfer, vault, workspace, store } = await twoWorkspaces([createDefaultSession('S')], sidebars)
    vault.writeAs(THERE, [{ op: 'putMeta', key: 'sidebars', value: JSON.stringify({ left: [createSection('Tone'), createSnippet('polite')], right: [] }) }])

    expect(await transfer.sendSnippets('left', tone.id, TARGET, 'move')).toBe(true)
    await store.flush()

    const there = JSON.parse(vault.vaults.get(THERE)!.meta.get('sidebars')!)
    expect(texts(there.left)).toEqual(['# Tone', 'polite', 'terse'])
    expect(texts(workspace.sidebars.left)).toEqual(['loose'])
    expect(texts(JSON.parse(vault.vaults.get(HERE)!.meta.get('sidebars')!).left)).toEqual(['loose'])
  })

  it('copies a snippet again when the other workspace\'s snippets change meanwhile, losing neither', async () => {
    const snippet = createSnippet('copied')
    const { transfer, vault } = await twoWorkspaces([createDefaultSession('S')], { left: [snippet], right: [] })
    const peek = vault.peekMeta.bind(vault)
    let first = true
    vi.spyOn(vault, 'peekMeta').mockImplementation(async (target, key) => {
      const current = await peek(target, key)
      if (first) {
        first = false
        // The other window adds a snippet between reading and writing.
        vault.writeAs(THERE, [{ op: 'putMeta', key: 'sidebars', value: JSON.stringify({ left: [createSnippet('added there')], right: [] }) }])
      }
      return current
    })

    expect(await transfer.sendSnippets('left', snippet.id, TARGET, 'copy')).toBe(true)
    expect(texts(JSON.parse(vault.vaults.get(THERE)!.meta.get('sidebars')!).left)).toEqual(['added there', 'copied'])
  })
})
