import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FLOW_TEMPLATES } from '~/lib/flow/templates'
import { createDefaultSession, createSection, createSidebars, createSnippet } from '~/lib/workspace'
import { HISTORY_MAX_CHARS, useWorkspaceStore } from '~/stores/workspace'

function setup() {
  const workspace = useWorkspaceStore()
  const session = workspace.activeSession
  const segment = session.flow.nodes.find(n => n.kind === 'segment')!
  return { workspace, session, segment, flow: () => workspace.activeSession.flow }
}

describe('workspace store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('starts with one active default session', () => {
    const { workspace, segment } = setup()
    expect(workspace.sessions).toHaveLength(1)
    expect(workspace.activeSession.title).toBe('Session 1')
    expect(segment.kind === 'segment' && segment.blocks.map(b => b.kind === 'message' ? b.role : b.kind))
      .toEqual(['snippets', 'system', 'user', 'assistant'])
  })

  it('adds sessions with unique titles and activates them', () => {
    const workspace = useWorkspaceStore()
    workspace.addSession()
    workspace.deleteSession(workspace.sessions[0]!.id)
    const added = workspace.addSession()

    expect(workspace.sessions.map(s => s.title)).toEqual(['Session 2', 'Session 3'])
    expect(workspace.activeId).toBe(added.id)
  })

  it('adds sessions from templates', () => {
    const workspace = useWorkspaceStore()
    const rag = workspace.addSession(FLOW_TEMPLATES.find(t => t.id === 'rag'))
    expect(rag.title).toBe('Knowledge Q&A (RAG)')
    expect(rag.flow.nodes.some(n => n.kind === 'knowledge')).toBe(true)
  })

  it('selects a neighbour when the active session is deleted', () => {
    const workspace = useWorkspaceStore()
    const [a, b, c] = [workspace.sessions[0]!, workspace.addSession(), workspace.addSession()]

    workspace.select(b.id)
    workspace.deleteSession(b.id)
    expect(workspace.activeId).toBe(c.id)

    workspace.deleteSession(c.id)
    expect(workspace.activeId).toBe(a.id)
  })

  it('replaces the last session instead of leaving the workspace empty', () => {
    const workspace = useWorkspaceStore()
    const only = workspace.sessions[0]!
    workspace.deleteSession(only.id)
    expect(workspace.sessions).toHaveLength(1)
    expect(workspace.activeSession.id).not.toBe(only.id)
  })

  it('duplicates a session next to the original', () => {
    const workspace = useWorkspaceStore()
    const original = workspace.sessions[0]!
    workspace.addSession()
    const copy = workspace.duplicate(original.id)!

    expect(workspace.sessions.indexOf(workspace.findSession(copy.id)!)).toBe(1)
    expect(workspace.activeId).toBe(copy.id)
  })

  it('edits the blocks of a segment', () => {
    const { workspace, session, segment } = setup()
    const blocks = () => workspace.findSegment(session.id, segment.id)!.blocks
    const [snippets, system, user] = blocks()

    workspace.updateMessage(session.id, segment.id, system!.id, { content: 'Be terse' })
    workspace.setRole(session.id, segment.id, user!.id, 'assistant')
    const items = [createSnippet('a'), createSection('B'), createSnippet('b')]
    workspace.setSnippets(session.id, segment.id, snippets!.id, items)
    workspace.moveBlock(session.id, segment.id, 0, 3)
    workspace.removeBlock(session.id, segment.id, user!.id)

    expect(blocks()).toMatchObject([
      { kind: 'message', role: 'system', content: 'Be terse' },
      { kind: 'message', role: 'assistant' },
      { kind: 'snippets', items }
    ])
  })

  it('ignores out-of-range moves and mismatched block kinds', () => {
    const { workspace, session, segment } = setup()
    const blocks = () => workspace.findSegment(session.id, segment.id)!.blocks
    const before = blocks().map(b => b.id)

    workspace.moveBlock(session.id, segment.id, 0, 99)
    workspace.setSnippets(session.id, segment.id, blocks()[1]!.id, [createSnippet('not a snippets block')])

    expect(blocks().map(b => b.id)).toEqual(before)
    expect(blocks()[1]).not.toHaveProperty('items')
  })

  it('switches between and deletes a message\'s versions, as edits that can be undone', () => {
    const { workspace, session, segment } = setup()
    const id = segment.kind === 'segment' ? segment.blocks.at(-1)!.id : ''
    const reply = () => workspace.findBlock(session.id, segment.id, id, 'message')!
    workspace.updateMessage(session.id, segment.id, id, { content: 'First' })
    workspace.newVersion(session.id, segment.id, id, 'Second')
    workspace.newVersion(session.id, segment.id, id, 'Third')
    expect(reply()).toMatchObject({ content: 'Third', versions: ['First', 'Second'] })
    expect(reply()).not.toHaveProperty('version')

    // Flipping through versions in quick succession is one undo step.
    workspace.showVersion(session.id, segment.id, id, 1)
    workspace.showVersion(session.id, segment.id, id, 0)
    workspace.showVersion(session.id, segment.id, id, 5) // out of range: ignored
    expect(reply()).toMatchObject({ content: 'First', versions: ['Second', 'Third'], version: 0 })
    workspace.undo(session.id)
    expect(reply()).toMatchObject({ content: 'Third', versions: ['First', 'Second'] })
    workspace.redo(session.id)

    // Editing by hand changes the version shown, which keeps the edit.
    workspace.updateMessage(session.id, segment.id, id, { content: 'First, edited' })
    workspace.showVersion(session.id, segment.id, id, 2)
    expect(reply().content).toBe('Third')
    workspace.showVersion(session.id, segment.id, id, 0)
    expect(reply().content).toBe('First, edited')

    workspace.removeVersion(session.id, segment.id, id)
    expect(reply()).toMatchObject({ content: 'Second', versions: ['Third'], version: 0 })
    workspace.removeVersion(session.id, segment.id, id)
    expect(reply()).toMatchObject({ content: 'Third' })
    expect(reply()).not.toHaveProperty('versions')
    expect(reply()).not.toHaveProperty('version')
    workspace.removeVersion(session.id, segment.id, id) // the only one stays

    expect(reply().content).toBe('Third')
    workspace.undo(session.id)
    expect(reply()).toMatchObject({ content: 'Second', versions: ['Third'], version: 0 })
  })

  it('adds, connects and removes nodes', () => {
    const { workspace, session, flow } = setup()
    const condition = workspace.addNode(session.id, 'condition', { x: 10.4, y: 20.6 })!
    const end = flow().nodes.find(n => n.kind === 'end')!

    expect(condition).toMatchObject({ key: 'condition', position: { x: 10, y: 21 }, parentId: null })
    expect(workspace.connect(session.id, { source: condition.id, sourceHandle: 'else', target: end.id })).toBe(true)
    expect(workspace.connect(session.id, { source: end.id, sourceHandle: 'out', target: condition.id })).toBe(false)
    expect(flow().edges).toHaveLength(3)

    workspace.removeNodes(session.id, [condition.id])
    expect(flow().nodes.some(n => n.id === condition.id)).toBe(false)
    expect(flow().edges).toHaveLength(2)
  })

  it('never deletes or copies the Start node, which the palette cannot add back', () => {
    const { workspace, session, flow } = setup()
    const start = flow().nodes.find(n => n.kind === 'start')!
    const before = { ...start.position }
    const group = workspace.groupNodes(session.id, [start.id])!

    expect(workspace.duplicateNodes(session.id, [start.id])).toEqual([])
    workspace.removeNodes(session.id, [group.id, start.id])

    expect(flow().nodes.filter(n => n.kind === 'start')).toEqual([expect.objectContaining({ id: start.id, parentId: null, position: before })])
    expect(flow().nodes.some(n => n.id === group.id)).toBe(false)
  })

  it('drops the edge of a removed condition branch', () => {
    const { workspace, session, flow } = setup()
    const condition = workspace.addNode(session.id, 'condition', { x: 0, y: 0 })!
    const end = flow().nodes.find(n => n.kind === 'end')!
    const branch = condition.branches[0]!
    workspace.connect(session.id, { source: condition.id, sourceHandle: branch.id, target: end.id })

    workspace.updateNode(session.id, condition.id, { branches: [] })

    expect(flow().edges.some(e => e.sourceHandle === branch.id)).toBe(false)
  })

  it('fans an output out to several steps', () => {
    const { workspace, session, flow, segment } = setup()
    const extra = workspace.addNode(session.id, 'segment', { x: 0, y: 300 })!
    const start = flow().nodes.find(n => n.kind === 'start')!

    expect(workspace.connect(session.id, { source: start.id, sourceHandle: 'out', target: extra.id })).toBe(true)
    expect(flow().edges.filter(e => e.source === start.id).map(e => e.target)).toEqual([segment.id, extra.id])
  })

  it('keeps what runs wrote to memory when undoing an edit', () => {
    const { workspace, session, flow } = setup()
    const facts = workspace.addNode(session.id, 'memory', { x: 0, y: 0 })!
    workspace.updateNode(session.id, facts.id, { memory: 'store' })
    workspace.renameSession(session.id, 'Before')
    workspace.updateFlowSettings(session.id, { system: 'An edit to undo' })
    workspace.saveMemoryEntries(session.id, { [facts.id]: ['Learned in a run'] })

    workspace.undo(session.id)

    expect(flow().settings.system).toBe('')
    expect(workspace.findNode(session.id, facts.id, 'memory')!.entries).toEqual(['Learned in a run'])
  })

  it('renames keys only to free, valid identifiers', () => {
    const { workspace, session, segment } = setup()
    expect(workspace.setKey(session.id, segment.id, 'draft')).toBe(true)
    expect(workspace.setKey(session.id, segment.id, 'start')).toBe(false)
    expect(workspace.setKey(session.id, segment.id, '2 bad')).toBe(false)
    expect(workspace.findNode(session.id, segment.id)!.key).toBe('draft')
  })

  it('moves nodes into and out of groups, keeping them in place on screen', () => {
    const { workspace, session, segment, flow } = setup()
    const group = workspace.addNode(session.id, 'group', { x: 1000, y: 1000 })!
    const node = () => workspace.findNode(session.id, segment.id)!

    workspace.moveNodes(session.id, [{ id: segment.id, position: { x: 1100, y: 1100 } }])
    expect(node()).toMatchObject({ parentId: group.id, position: { x: 100, y: 100 } })

    // Moving the group keeps its contents inside.
    workspace.moveNodes(session.id, [{ id: group.id, position: { x: 2000, y: 2000 } }])
    expect(node().parentId).toBe(group.id)

    workspace.moveNodes(session.id, [{ id: segment.id, position: { x: -2000, y: -2000 } }])
    expect(node()).toMatchObject({ parentId: null, position: { x: 0, y: 0 } })
    expect(flow().nodes).toHaveLength(4)
  })

  it('groups and ungroups nodes', () => {
    const { workspace, session, segment, flow } = setup()
    const memory = workspace.addNode(session.id, 'memory', { x: 320, y: 300 })!

    const group = workspace.groupNodes(session.id, [segment.id, memory.id])!
    expect(flow().nodes[0]!.id).toBe(group.id)
    expect(workspace.findNode(session.id, segment.id)!.parentId).toBe(group.id)
    expect(group.width).toBeGreaterThan(256)

    workspace.ungroup(session.id, group.id)
    expect(workspace.findNode(session.id, segment.id)).toMatchObject({ parentId: null, position: { x: 320, y: 40 } })
  })

  it('removes a group with everything in it', () => {
    const { workspace, session, segment, flow } = setup()
    const group = workspace.groupNodes(session.id, [segment.id])!
    workspace.removeNodes(session.id, [group.id])
    expect(flow().nodes.map(n => n.kind)).toEqual(['start', 'end'])
    expect(flow().edges).toEqual([])
  })

  it('duplicates nodes with new keys next to the originals', () => {
    const { workspace, session, segment, flow } = setup()
    const [copy] = workspace.duplicateNodes(session.id, [segment.id])
    expect(copy).toMatchObject({ key: 'reply2', title: 'Conversation', position: { x: 360, y: 80 } })
    expect(flow().nodes).toHaveLength(4)
  })

  it('undoes and redoes flow edits', () => {
    const { workspace, session, flow } = setup()
    expect(workspace.canUndo(session.id)).toBe(false)
    const note = workspace.addNode(session.id, 'note', { x: 0, y: 0 })!
    workspace.updateNode(session.id, note.id, { text: 'a' })
    workspace.updateNode(session.id, note.id, { text: 'ab' }) // same undo step as the edit before

    expect(workspace.undo(session.id)).toBe(true)
    expect(flow().nodes.find(n => n.id === note.id)).toMatchObject({ text: '' })
    workspace.undo(session.id)
    expect(flow().nodes.some(n => n.id === note.id)).toBe(false)
    expect(workspace.canRedo(session.id)).toBe(true)

    workspace.redo(session.id)
    workspace.redo(session.id)
    expect(flow().nodes.find(n => n.id === note.id)).toMatchObject({ text: 'ab' })
    expect(workspace.redo(session.id)).toBe(false)
  })

  it('keeps fewer undo steps for flows with large documents', () => {
    const { workspace, session } = setup()
    const knowledge = workspace.addNode(session.id, 'knowledge', { x: 0, y: 0 })!
    workspace.updateNode(session.id, knowledge.id, { documents: [{ id: 'd', name: 'Big', text: 'x'.repeat(HISTORY_MAX_CHARS / 4) }] })
    for (let i = 0; i < 10; i++) workspace.addNode(session.id, 'note', { x: i, y: 0 })

    let steps = 0
    while (workspace.undo(session.id)) steps++
    expect(steps).toBeGreaterThan(1)
    expect(steps).toBeLessThan(5)
  })

  it('renames, ignoring blank names', () => {
    const workspace = useWorkspaceStore()
    const id = workspace.activeId
    workspace.renameSession(id, '  Research  ')
    workspace.renameSession(id, '   ')
    expect(workspace.activeSession.title).toBe('Research')
  })

  it('replaces everything when a file is loaded', () => {
    const workspace = useWorkspaceStore()
    const loaded = [createDefaultSession('Loaded A'), createDefaultSession('Loaded B')]
    const sidebars = { ...createSidebars(), right: [createSnippet('from file')] }
    workspace.restore({ sessions: loaded, sidebars })

    expect(workspace.sessions.map(s => s.title)).toEqual(['Loaded A', 'Loaded B'])
    expect(workspace.activeId).toBe(loaded[0]!.id)
    expect(workspace.sidebars).toEqual(sidebars)
  })

  it('keeps the sidebars when the last session is deleted', () => {
    const workspace = useWorkspaceStore()
    const items = [createSection('Generic'), createSnippet('Be concise')]
    workspace.setSidebar('left', items)

    workspace.deleteSession(workspace.activeId)

    expect(workspace.sidebars).toEqual({ left: items, right: [] })
  })
})

describe('session archive', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  /** Three tabs, the middle one edited (so it has undo history) and shown. */
  function threeTabs() {
    const workspace = useWorkspaceStore()
    const [a, b, c] = [workspace.sessions[0]!, workspace.addSession(), workspace.addSession()]
    workspace.updateFlowSettings(b.id, { system: 'Be terse' })
    workspace.select(b.id)
    return { workspace, a, b, c }
  }

  const titles = (sessions: readonly { title: string }[]) => sessions.map(s => s.title)

  it('archives a tab, keeping the session with its flow and undo history', () => {
    const { workspace, b, c } = threeTabs()

    workspace.archiveSession(b.id)

    expect(titles(workspace.openSessions)).toEqual(['Session 1', 'Session 3'])
    expect(titles(workspace.archivedSessions)).toEqual(['Session 2'])
    expect(workspace.sessions).toHaveLength(3)
    expect(workspace.findSession(b.id)!.archivedAt).toEqual(expect.any(Number))
    expect(workspace.findFlow(b.id)!.settings.system).toBe('Be terse')
    expect(workspace.canUndo(b.id)).toBe(true)
    // The tab that took its place is shown.
    expect(workspace.activeId).toBe(c.id)
    expect(workspace.activeSession.id).toBe(c.id)
  })

  it('shows the tab before when the last tab on the right is archived', () => {
    const { workspace, b, c } = threeTabs()
    workspace.select(c.id)
    workspace.archiveSession(c.id)
    expect(workspace.activeId).toBe(b.id)
  })

  it('keeps showing the active tab when another one is archived', () => {
    const { workspace, a, b } = threeTabs()
    workspace.archiveSession(a.id)
    expect(workspace.activeId).toBe(b.id)
  })

  it('opens a new session in place of the last tab when it is archived', () => {
    const workspace = useWorkspaceStore()
    const only = workspace.sessions[0]!

    workspace.archiveSession(only.id)

    expect(titles(workspace.archivedSessions)).toEqual(['Session 1'])
    expect(titles(workspace.openSessions)).toEqual(['Session 2'])
    expect(workspace.activeSession.title).toBe('Session 2')
  })

  it('opens an archived session again as the last tab, with its undo history', () => {
    const { workspace, a, b } = threeTabs()
    workspace.archiveSession(b.id)
    workspace.select(a.id)

    workspace.unarchiveSession(b.id)

    expect(titles(workspace.openSessions)).toEqual(['Session 1', 'Session 3', 'Session 2'])
    expect(workspace.archivedSessions).toEqual([])
    expect(workspace.activeId).toBe(b.id)
    expect('archivedAt' in workspace.findSession(b.id)!).toBe(false)
    expect(workspace.undo(b.id)).toBe(true)
    expect(workspace.findFlow(b.id)!.settings.system).toBe('')
  })

  it('lists the archive with the most recently archived first', () => {
    const { workspace, a, b, c } = threeTabs()
    vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(3_000).mockReturnValueOnce(2_000)
    workspace.archiveSession(a.id)
    workspace.archiveSession(b.id)
    workspace.archiveSession(c.id)

    expect(titles(workspace.archivedSessions)).toEqual(['Session 2', 'Session 3', 'Session 1'])
  })

  it('never shows an archived session, and ignores archiving it again', () => {
    const { workspace, a, b } = threeTabs()
    workspace.archiveSession(a.id)
    const archivedAt = workspace.findSession(a.id)!.archivedAt

    workspace.select(a.id)
    workspace.archiveSession(a.id)

    expect(workspace.activeId).toBe(b.id)
    expect(workspace.findSession(a.id)!.archivedAt).toBe(archivedAt)
  })

  it('deletes an archived session without touching the tabs', () => {
    const { workspace, b } = threeTabs()
    workspace.archiveSession(b.id)
    const shown = workspace.activeId

    workspace.deleteSession(b.id)

    expect(workspace.findSession(b.id)).toBeUndefined()
    expect(workspace.archivedSessions).toEqual([])
    expect(workspace.openSessions).toHaveLength(2)
    expect(workspace.activeId).toBe(shown)
    expect(workspace.canUndo(b.id)).toBe(false)
  })

  it('keeps the archive and its undo history when the last tab is deleted', () => {
    const { workspace, a, b, c } = threeTabs()
    workspace.archiveSession(a.id)
    workspace.archiveSession(b.id)

    workspace.deleteSession(c.id)

    expect(titles(workspace.archivedSessions).sort()).toEqual(['Session 1', 'Session 2'])
    expect(workspace.openSessions).toHaveLength(1)
    expect(workspace.activeSession.id).not.toBe(c.id)
    expect(workspace.canUndo(b.id)).toBe(true)
  })

  it('numbers new sessions after the open tabs, never reusing an archived title', () => {
    const { workspace, a, b } = threeTabs()
    workspace.archiveSession(a.id)
    workspace.archiveSession(b.id)

    // One tab is open ("Session 3"), and "Session 2" is archived.
    expect(workspace.addSession().title).toBe('Session 4')
  })

  it('opens a new tab when a loaded workspace has only archived sessions', () => {
    const workspace = useWorkspaceStore()
    const archived = { ...createDefaultSession('Old'), archivedAt: 1 }

    workspace.restore({ sessions: [archived], sidebars: createSidebars() })

    expect(titles(workspace.archivedSessions)).toEqual(['Old'])
    expect(titles(workspace.openSessions)).toEqual(['Session 1'])
    expect(workspace.activeSession.title).toBe('Session 1')
  })

  it('shows the first open one of added sessions, and stays put if all are archived', () => {
    const workspace = useWorkspaceStore()
    const shown = workspace.activeId

    workspace.addSessions([{ ...createDefaultSession('Archived'), archivedAt: 1 }])
    expect(workspace.activeId).toBe(shown)

    const open = createDefaultSession('Open')
    workspace.addSessions([{ ...createDefaultSession('Archived too'), archivedAt: 2 }, open])
    expect(workspace.activeId).toBe(open.id)
    expect(titles(workspace.archivedSessions)).toEqual(['Archived too', 'Archived'])
  })
})
