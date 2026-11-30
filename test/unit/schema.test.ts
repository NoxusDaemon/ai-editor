import { describe, expect, it } from 'vitest'
import { FLOW_TEMPLATES } from '~/lib/flow/templates'
import { InvalidDocumentError, parseSession, parseWorkspace, serializeWorkspace } from '~/lib/schema'
import { createDefaultSession, createSection, createSession, createSidebars, createSnippet, type Session, type Workspace } from '~/lib/workspace'

const workspaceOf = (sessions: Session[], sidebars = createSidebars()): Workspace => ({ sessions, sidebars })
const blocksOf = (session: Session) => session.flow.nodes.find(n => n.kind === 'segment')?.blocks

describe('workspace schema', () => {
  it('round-trips the current format', () => {
    const workspace = workspaceOf(
      [createDefaultSession('A', 'model-a'), createDefaultSession('B')],
      { left: [createSection('Plot'), createSnippet('a twist')], right: [createSnippet('Be brief')] }
    )
    expect(parseWorkspace(JSON.parse(serializeWorkspace(workspace)))).toEqual(workspace)
  })

  it('keeps which sessions are archived, in files and stored sessions', () => {
    const archived = { ...createDefaultSession('Archived'), archivedAt: 1_700_000_000_000 }
    const open = createDefaultSession('Open')
    const file = JSON.parse(serializeWorkspace(workspaceOf([open, archived])))

    expect(file.version).toBe(5)
    expect('archivedAt' in file.sessions[0]).toBe(false)
    expect(parseWorkspace(file).sessions.map(s => s.archivedAt)).toEqual([undefined, 1_700_000_000_000])
    expect(parseSession(JSON.parse(JSON.stringify(archived))).archivedAt).toBe(1_700_000_000_000)
    // Open sessions are stored as they were before archiving existed.
    expect(JSON.stringify(parseSession(JSON.parse(JSON.stringify(open))))).not.toContain('archivedAt')
  })

  it('keeps a message\'s versions, in files and stored sessions', () => {
    const session = createDefaultSession('A')
    const reply = blocksOf(session)!.at(-1)!
    Object.assign(reply, { content: 'First', versions: ['Second', 'Third'], version: 0 })
    const file = JSON.parse(serializeWorkspace(workspaceOf([session, createDefaultSession('B')])))

    expect(file.version).toBe(5)
    expect(blocksOf(parseWorkspace(file).sessions[0]!)!.at(-1)).toEqual({ ...reply })
    expect(blocksOf(parseSession(JSON.parse(JSON.stringify(session))))!.at(-1)).toEqual({ ...reply })
    // Messages with one version are stored as they were before versions existed.
    expect(JSON.stringify(file.sessions[1])).not.toMatch(/"versions?"/)
  })

  it('keeps the text of a message whose versions are damaged', () => {
    const session = createDefaultSession('A')
    Object.assign(blocksOf(session)!.at(-1)!, { content: 'Shown', versions: 'lost', version: -1 })
    const reply = blocksOf(parseSession(JSON.parse(JSON.stringify(session))))!.at(-1)!
    expect(reply).toMatchObject({ content: 'Shown', versions: undefined, version: undefined })
  })

  it('keeps a reply\'s reasoning, and each kept version\'s', () => {
    const session = createDefaultSession('A')
    const reply = blocksOf(session)!.at(-1)!
    Object.assign(reply, { content: 'Lyon.', reasoning: 'Paris? No.', versions: ['Paris.', { content: 'Nice.', reasoning: 'Hmm.' }] })
    const file = JSON.parse(serializeWorkspace(workspaceOf([session])))

    expect(blocksOf(parseWorkspace(file).sessions[0]!)!.at(-1)).toEqual({ ...reply })
    expect(blocksOf(parseSession(JSON.parse(JSON.stringify(session))))!.at(-1)).toEqual({ ...reply })
    // A version stored with no reasoning reads as its text; damaged reasoning is dropped, keeping the text.
    Object.assign(reply, { reasoning: 42, versions: [{ content: 'Paris.', reasoning: '' }] })
    expect(blocksOf(parseSession(JSON.parse(JSON.stringify(session))))!.at(-1)).toMatchObject({ content: 'Lyon.', reasoning: undefined, versions: ['Paris.'] })
  })

  it('opens a session whose archive time is damaged as a tab', () => {
    const session = { ...createDefaultSession('A'), archivedAt: 'yesterday' }
    expect(parseSession(JSON.parse(JSON.stringify(session))).archivedAt).toBeUndefined()
  })

  it('round-trips every template flow', () => {
    const workspace = workspaceOf(FLOW_TEMPLATES.map(t => createSession({ title: t.title, flow: t.create() })))
    expect(parseWorkspace(JSON.parse(serializeWorkspace(workspace)))).toEqual(workspace)
  })

  it('fills in node fields missing from older v4 files', () => {
    const session = createDefaultSession('A')
    const file = JSON.parse(serializeWorkspace(workspaceOf([session])))
    const segment = file.sessions[0].flow.nodes[1]
    delete segment.schema
    delete segment.retries
    delete file.sessions[0].flow.settings

    const parsed = parseWorkspace(file).sessions[0]!.flow
    expect(parsed.nodes[1]).toMatchObject({ schema: '', retries: 2 })
    expect(parsed.settings).toMatchObject({ context: 'conversation', maxSteps: 200 })
  })

  it('migrates v3 files: their blocks become a conversation segment', () => {
    const v3 = {
      format: 'ai-editor',
      version: 3,
      sessions: [{ id: 's1', title: 'Old', model: 'm', blocks: [{ id: 'b1', kind: 'message', role: 'user', content: 'Hello' }] }],
      sidebars: { left: [createSnippet('kept')], right: [] }
    }
    const { sessions, sidebars } = parseWorkspace(v3)
    expect(sessions[0]).toMatchObject({ id: 's1', title: 'Old', model: 'm' })
    expect(sessions[0]!.flow.nodes.map(n => n.kind)).toEqual(['start', 'segment', 'end'])
    expect(blocksOf(sessions[0]!)).toEqual(v3.sessions[0]!.blocks)
    expect(sidebars.left).toHaveLength(1)
  })

  it('migrates v2 files, whose snippets were plain strings', () => {
    const v2 = {
      format: 'ai-editor',
      version: 2,
      sessions: [{
        id: 's1',
        title: 'Old',
        model: '',
        blocks: [
          { id: 'b1', kind: 'snippets', items: ['alpha', 'beta'] },
          { id: 'b2', kind: 'message', role: 'user', content: 'Hello' }
        ]
      }]
    }

    const { sessions, sidebars } = parseWorkspace(v2)

    expect(blocksOf(sessions[0]!)![0]).toMatchObject({
      id: 'b1',
      kind: 'snippets',
      items: [{ kind: 'snippet', text: 'alpha' }, { kind: 'snippet', text: 'beta' }]
    })
    expect(blocksOf(sessions[0]!)![1]).toEqual(v2.sessions[0]!.blocks[1])
    expect(sidebars).toEqual({ left: [], right: [] })
  })

  it('migrates files from the original app', () => {
    const legacy = [
      {
        label: '1',
        selectedModel: 'liquid/lfm2.5-1.2b',
        stopController: { some: 'leaked runtime state' },
        promptsList: [
          { key: 'Cache', content: ['alpha', 'beta'], type: 'Segments' },
          { key: 'System', content: ' ', type: 'Editor' },
          { key: 'User', content: 'Hello', type: 'Editor' },
          { key: 'Assistant', content: 'Hi!', type: 'Editor' },
          { key: 'Narrator', content: 'unknown role', type: 'Editor' }
        ]
      },
      { label: 'Custom name', promptsList: [] }
    ]

    const [first, second] = parseWorkspace(legacy).sessions

    expect(first).toMatchObject({ title: 'Session 1', model: 'liquid/lfm2.5-1.2b' })
    expect(blocksOf(first!)).toMatchObject([
      { kind: 'snippets', items: [{ kind: 'snippet', text: 'alpha' }, { kind: 'snippet', text: 'beta' }] },
      { kind: 'message', role: 'system', content: '' },
      { kind: 'message', role: 'user', content: 'Hello' },
      { kind: 'message', role: 'assistant', content: 'Hi!' },
      { kind: 'message', role: 'user', content: 'unknown role' }
    ])
    expect(first).not.toHaveProperty('stopController')
    expect(second).toMatchObject({ title: 'Custom name', model: '' })
    expect(blocksOf(second!)).toEqual([])
  })

  it('replaces duplicate ids so lists render correctly', () => {
    const session = createDefaultSession()
    const file = JSON.parse(serializeWorkspace(workspaceOf([session, session], { left: [createSnippet('x'), createSnippet('y')], right: [] })))
    file.sessions[0].flow.nodes[1].blocks.forEach((b: { id: string }) => (b.id = 'same'))
    file.sidebars.left.forEach((item: { id: string }) => (item.id = 'same'))
    const parsed = parseWorkspace(file)

    const ids = [
      ...parsed.sessions.map(s => s.id),
      ...parsed.sessions.flatMap(s => s.flow.nodes.map(n => n.id)),
      ...blocksOf(parsed.sessions[0]!)!.map(b => b.id),
      ...parsed.sidebars.left.map(item => item.id)
    ]
    expect(new Set(ids).size).toBe(ids.length)
    // Edges still point at the first copy's nodes.
    expect(parsed.sessions[0]!.flow.edges).toHaveLength(2)
  })

  it('turns v4 Parallel and Join nodes into fan-out wiring and parallel loops', () => {
    const node = (kind: string, id: string, extra: object = {}) => ({ id, key: id, title: id, kind, ...extra })
    const edge = (source: string, sourceHandle: string, target: string) => ({ id: `${source}-${sourceHandle}-${target}`, source, sourceHandle, target })
    const file = {
      format: 'ai-editor',
      version: 4,
      sidebars: { left: [], right: [] },
      sessions: [{
        id: 's',
        title: 'Old',
        model: '',
        flow: {
          nodes: [
            node('start', 'start'),
            node('parallel', 'fan', { branches: [{ id: 'a', label: 'Skeptic' }, { id: 'b', label: 'Other' }] }),
            node('segment', 'skeptic'),
            node('segment', 'other'),
            node('join', 'views', { wait: 'first', keepConversation: true }),
            node('segment', 'weigh', { blocks: [{ id: 'm', kind: 'message', role: 'user', content: '{{nodes.views.output.skeptic}} / {{nodes.views.output.missing}} / {{nodes.views.output}}' }] }),
            node('parallel', 'each', { mode: 'map', items: '[1, 2]' }),
            node('segment', 'work'),
            node('join', 'all'),
            node('end', 'end', { output: '{{nodes.all.output}}' })
          ],
          edges: [
            edge('start', 'out', 'fan'),
            edge('fan', 'a', 'skeptic'),
            edge('fan', 'b', 'other'),
            edge('skeptic', 'out', 'views'),
            edge('other', 'out', 'views'),
            edge('views', 'out', 'weigh'),
            edge('weigh', 'out', 'each'),
            edge('each', 'each', 'work'),
            edge('work', 'out', 'all'),
            edge('all', 'out', 'end')
          ]
        }
      }]
    }

    const { flow } = parseWorkspace(file).sessions[0]!
    const links = flow.edges.map(e => `${e.source}.${e.sourceHandle}→${e.target}`).sort()

    expect(flow.nodes.map(n => n.kind)).not.toContain('parallel')
    expect(flow.nodes.map(n => n.kind)).not.toContain('join')
    expect(links).toEqual([
      'each.body→work',
      'each.done→end',
      'skeptic.out→weigh',
      'other.out→weigh',
      'start.out→other',
      'start.out→skeptic',
      'weigh.out→each',
      'work.out→each'
    ].sort())
    const weigh = flow.nodes.find(n => n.key === 'weigh')!
    expect(weigh).toMatchObject({ merge: { wait: 'first', keepMessages: true } })
    expect(weigh.kind === 'segment' && weigh.blocks[0]).toMatchObject({ content: '{{nodes.skeptic.output}} / {{inputs}} / {{nodes.weigh.inputs}}' })
    expect(flow.nodes.find(n => n.key === 'each')).toMatchObject({ kind: 'loop', mode: 'forEach', items: '[1, 2]', parallel: true })
    expect(flow.nodes.find(n => n.key === 'end')).toMatchObject({ output: '{{nodes.each.output}}' })
  })

  it('explains why a file cannot be opened', () => {
    expect(() => parseWorkspace({ hello: 'world' })).toThrow(InvalidDocumentError)
    expect(() => parseWorkspace({ format: 'ai-editor', version: 6, sessions: [] })).toThrow('newer version')
    expect(() => parseWorkspace({ format: 'ai-editor', version: 4, sessions: [] })).toThrow('damaged')
    expect(() => parseWorkspace({ format: 'ai-editor', version: 3, sessions: [] })).toThrow('damaged')
    expect(() => parseWorkspace({ format: 'ai-editor', version: 2, sessions: [{ id: 1 }] })).toThrow('damaged')
  })
})
