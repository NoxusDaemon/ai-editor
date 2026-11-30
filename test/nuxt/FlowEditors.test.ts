import { enableAutoUnmount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import FlowConditionEditor from '~/components/flow/FlowConditionEditor.vue'
import FlowLoopEditor from '~/components/flow/FlowLoopEditor.vue'
import FlowMemoryEditor from '~/components/flow/FlowMemoryEditor.vue'
import FlowMarkedText from '~/components/flow/FlowMarkedText.vue'
import FlowNodeFocus from '~/components/flow/FlowNodeFocus.vue'
import FlowSetEditor from '~/components/flow/FlowSetEditor.vue'
import type { FlowNode } from '~/lib/flow/types'
import { useSettingsStore } from '~/stores/settings'
import { useWorkspaceStore } from '~/stores/workspace'
import { mountInApp } from './mount'

function setup() {
  const workspace = useWorkspaceStore()
  workspace.replaceAll([])
  const session = workspace.activeSession
  const node = <K extends FlowNode['kind']>(kind: K) => workspace.addNode(session.id, kind, { x: 0, y: 0 })!
  return { workspace, session, node }
}

// Editors left mounted would re-render against the next test's fresh store.
enableAutoUnmount(afterEach)

/** Clicks a switch by its test id, which Nuxt UI puts on the switch itself. */
async function toggle(wrapper: { find: (selector: string) => { exists: () => boolean, trigger: (event: string) => Promise<void> } }, id: string) {
  const found = wrapper.find(`button[data-testid=${id}], [data-testid=${id}] button`)
  if (!found.exists()) throw new Error(`No switch ${id}`)
  await found.trigger('click')
}

describe('flow editors', () => {
  beforeEach(() => {
    useWorkspaceStore().replaceAll([])
    const settings = useSettingsStore()
    settings.nodeSettingsOpen = true
    settings.nodeSettingsPinned = true
  })

  it('edits condition cases and checks their expressions', async () => {
    const { workspace, session, node } = setup()
    const condition = node('condition')
    const wrapper = await mountInApp(FlowConditionEditor, { sessionId: session.id, node: condition })

    await wrapper.get('[data-testid=add-branch]').trigger('click')
    expect(workspace.findNode(session.id, condition.id, 'condition')!.branches).toHaveLength(2)

    const expression = wrapper.findAll('[data-testid=condition-branch] input')[1]!
    await expression.setValue('vars.score >')
    expect(wrapper.text()).toContain('Expected a value')
    await expression.setValue('vars.score > 3')
    expect(workspace.findNode(session.id, condition.id, 'condition')!.branches[0]!.expression).toBe('vars.score > 3')
    expect(wrapper.text()).not.toContain('Expected a value')
  })

  it('lists the paths arriving at a condition and adds a case for each, true for the winner', async () => {
    const { workspace, session, node } = setup()
    const condition = node('condition')
    const schema = JSON.stringify({ type: 'object', properties: { score: { type: 'integer' }, note: { type: 'string' } } })
    for (const key of ['fan', 'critic']) {
      const rater = node('segment')
      workspace.setKey(session.id, rater.id, key)
      workspace.updateNode(session.id, rater.id, { title: key === 'fan' ? 'Fan' : 'Critic', schema })
      workspace.connect(session.id, { source: rater.id, sourceHandle: 'out', target: condition.id })
    }
    const wrapper = await mountInApp(FlowConditionEditor, { sessionId: session.id, node: condition })

    const paths = wrapper.get('[data-testid=condition-paths]')
    expect(paths.text()).toContain('paths.fan')
    expect(paths.text()).toContain('paths.critic')
    expect(paths.text()).toContain('.score')
    expect(paths.text()).toContain('paths.fan.score > paths.critic.score')

    await wrapper.get('[data-testid=cases-per-path]').trigger('click')
    expect(workspace.findNode(session.id, condition.id, 'condition')!.branches.map(b => [b.label, b.expression])).toEqual([
      ['Fan', 'best(paths, "score") == "fan"'],
      ['Critic', 'best(paths, "score") == "critic"']
    ])
  })

  it('edits variables', async () => {
    const { workspace, session, node } = setup()
    const set = node('set')
    const wrapper = await mountInApp(FlowSetEditor, { sessionId: session.id, node: set })

    const [name, expression] = wrapper.get('[data-testid=assignment]').findAll('input')
    await name!.setValue('state')
    await expression!.setValue('"review"')

    expect(workspace.findNode(session.id, set.id, 'set')!.assignments[0]).toMatchObject({ name: 'state', expression: '"review"' })
  })

  it('switches a variables node to constants, unwiring it and turning its values into text', async () => {
    const { workspace, session, node } = setup()
    const set = node('set')
    const start = session.flow.nodes.find(n => n.kind === 'start')!
    workspace.connect(session.id, { source: start.id, sourceHandle: 'out', target: set.id })
    workspace.updateNode(session.id, set.id, { assignments: [{ id: 'a', name: 'tone', expression: '"Be brief."' }] })
    const wrapper = await mountInApp(FlowSetEditor, { sessionId: session.id, node: workspace.findNode(session.id, set.id, 'set')! })

    await wrapper.findAll('[data-testid=set-mode] input, [data-testid=set-mode] button[role=radio]').at(-1)!.trigger('click')

    const current = workspace.findNode(session.id, set.id, 'set')!
    expect(current).toMatchObject({ constant: true, title: 'Constants', assignments: [{ name: 'tone', expression: 'Be brief.' }] })
    expect(workspace.findFlow(session.id)!.edges.some(edge => edge.target === set.id)).toBe(false)
    expect(wrapper.text()).toContain('{{const.tone}}')
  })

  it('shows where paths meet, with settings for waiting and the conversation', async () => {
    const { workspace, session, node } = setup()
    const segment = session.flow.nodes.find(n => n.kind === 'segment')!
    const other = node('set')
    workspace.connect(session.id, { source: other.id, sourceHandle: 'out', target: segment.id })
    const wrapper = await mountInApp(FlowNodeFocus, { sessionId: session.id, node: segment })
    const current = () => workspace.findSegment(session.id, segment.id)!

    expect(wrapper.text()).toContain('Where paths meet')
    await toggle(wrapper, 'merge-keep-messages')
    expect(current().merge.keepMessages).toBe(true)
    await toggle(wrapper, 'merge-show-inputs')
    expect(current().showInputs).toBe(false)
  })

  it('turns on scoring the paths that meet at a segment, with its range', async () => {
    const { workspace, session, node } = setup()
    const segment = session.flow.nodes.find(n => n.kind === 'segment')!
    const other = node('set')
    workspace.connect(session.id, { source: other.id, sourceHandle: 'out', target: segment.id })
    const wrapper = await mountInApp(FlowNodeFocus, { sessionId: session.id, node: segment })
    const current = () => workspace.findSegment(session.id, segment.id)!

    expect(wrapper.find('[data-testid=merge-score-settings]').exists()).toBe(false)
    await toggle(wrapper, 'merge-score')
    expect(current().score.enabled).toBe(true)

    const settings = wrapper.get('[data-testid=merge-score-settings]')
    expect(settings.text()).toContain(`start, ${other.key}`)
    expect(settings.text()).toContain(`nodes.${segment.key}.output.bestScore >= 7`)
    await wrapper.get('input[data-testid=score-max]').setValue('5')
    expect(current().score).toMatchObject({ min: 1, max: 5 })
    // Showing the outputs is part of scoring, so its own switch goes away.
    expect(wrapper.find('[data-testid=merge-show-inputs]').exists()).toBe(false)
  })

  it('switches a segment reading and writing each store memory', async () => {
    const { workspace, session, node } = setup()
    const segment = session.flow.nodes.find(n => n.kind === 'segment')!
    const facts = node('memory')
    workspace.updateNode(session.id, facts.id, { memory: 'store' })
    const wrapper = await mountInApp(FlowNodeFocus, { sessionId: session.id, node: segment })
    const flow = () => workspace.findFlow(session.id)!

    await toggle(wrapper, `reads-${facts.key}`)
    expect(flow().edges.some(e => e.source === facts.id && e.target === segment.id && e.sourceHandle === 'ctx')).toBe(true)
    await toggle(wrapper, `writes-${facts.key}`)
    expect(workspace.findSegment(session.id, segment.id)!.memoryWrites).toEqual([facts.id])
    await toggle(wrapper, `reads-${facts.key}`)
    expect(flow().edges.some(e => e.source === facts.id)).toBe(false)
  })

  it('edits a saved memory entry in place, and forgets one cleared', async () => {
    const { workspace, session, node } = setup()
    const facts = node('memory')
    workspace.updateNode(session.id, facts.id, { memory: 'store', entries: ['Likes tea', 'Lives in York'] })
    const wrapper = await mountInApp(FlowMemoryEditor, { sessionId: session.id, node: workspace.findNode(session.id, facts.id, 'memory')! })
    const entries = () => workspace.findNode(session.id, facts.id, 'memory')!.entries

    const [first, second] = wrapper.findAll('[data-testid=memory-entry] textarea, textarea[data-testid=memory-entry]')
    await second!.setValue('Lives in Leeds')
    expect(entries()).toEqual(['Likes tea', 'Lives in Leeds'])
    await first!.setValue('')
    await first!.trigger('blur')
    expect(entries()).toEqual(['Lives in Leeds'])
  })

  it('turns memory entries saved as JSON into readable text', async () => {
    const { workspace, session, node } = setup()
    const facts = node('memory')
    workspace.updateNode(session.id, facts.id, { memory: 'store', entries: ['{"mood":"calm"}', 'Plain'] })
    const wrapper = await mountInApp(FlowMemoryEditor, { sessionId: session.id, node: workspace.findNode(session.id, facts.id, 'memory')! })

    const button = wrapper.get('[data-testid=readable-entries]')
    expect(button.text()).toContain('1 JSON entry')
    await button.trigger('click')
    expect(workspace.findNode(session.id, facts.id, 'memory')!.entries).toEqual(['Mood: calm', 'Plain'])
  })

  it('runs a loop’s iterations at the same time when asked', async () => {
    const { workspace, session, node } = setup()
    const loop = node('loop')
    const wrapper = await mountInApp(FlowLoopEditor, { sessionId: session.id, node: loop })

    await toggle(wrapper, 'loop-parallel')

    expect(workspace.findNode(session.id, loop.id, 'loop')!.parallel).toBe(true)
  })

  it('marks where memory and knowledge go into a segment, with what they hold', async () => {
    const { workspace, session, node } = setup()
    const segment = session.flow.nodes.find(n => n.kind === 'segment')!
    const notes = node('memory')
    workspace.updateNode(session.id, notes.id, { title: 'Style guide', content: 'Short sentences.' })
    const facts = node('memory')
    workspace.updateNode(session.id, facts.id, { title: 'Facts', memory: 'store', entries: ['Likes tea'], placement: 'message' })
    workspace.connect(session.id, { source: notes.id, sourceHandle: 'ctx', target: segment.id })
    workspace.connect(session.id, { source: facts.id, sourceHandle: 'ctx', target: segment.id })
    const wrapper = await mountInApp(FlowNodeFocus, { sessionId: session.id, node: segment })

    expect(wrapper.get('[data-testid=context-marker-system]').text()).toContain('Style guide')
    const inserted = wrapper.get('[data-testid=context-marker-message]')
    expect(inserted.text()).toContain('Facts')
    // Just before the segment's first user message.
    expect(inserted.element.nextElementSibling?.getAttribute('data-role')).toBe('user')
    wrapper.unmount()
  })

  it('highlights recalled memory inside what was sent', async () => {
    const wrapper = await mountInApp(FlowMarkedText, {
      text: 'Be kind.\n\n## Facts\n- Likes tea\n\nAnswer briefly.',
      marks: [{ nodeId: 'facts', kind: 'memory', title: 'Facts', placement: 'system', text: '## Facts\n- Likes tea' }]
    })

    const mark = wrapper.get('[data-testid=recalled-facts]')
    expect(mark.text()).toBe('Facts## Facts\n- Likes tea')
    expect(wrapper.text()).toContain('Answer briefly.')
  })

  it('opens a segment with its messages, settings and a schema check', async () => {
    const { workspace, session } = setup()
    const segment = session.flow.nodes.find(n => n.kind === 'segment')!
    const wrapper = await mountInApp(FlowNodeFocus, { sessionId: session.id, node: segment })

    expect(wrapper.findAll('[data-testid=message-block]')).toHaveLength(3)
    expect(wrapper.find('[data-testid=snippets-block]').exists()).toBe(true)

    await wrapper.get('textarea[data-testid=segment-schema]').setValue('{ not json')
    expect(wrapper.text()).toContain('The schema is not valid JSON')

    await wrapper.get('[data-testid=node-title]').setValue('Greeter')
    expect(workspace.findNode(session.id, segment.id)!.title).toBe('Greeter')

    const key = wrapper.get('input[data-testid=node-key]')
    await key.setValue('greeter')
    await key.trigger('blur')
    expect(workspace.findNode(session.id, segment.id)!.key).toBe('greeter')
  })

  it('pins, closes and reopens a segment\'s settings column', async () => {
    const { session } = setup()
    const segment = session.flow.nodes.find(n => n.kind === 'segment')!
    const wrapper = await mountInApp(FlowNodeFocus, { sessionId: session.id, node: segment })
    const settings = useSettingsStore()
    const column = () => wrapper.find('[data-testid=node-settings]')

    expect(column().exists()).toBe(true)
    expect(column().text()).toContain('Structured output')

    await wrapper.get('[data-testid=node-settings-pin]').trigger('click')
    expect(settings.nodeSettingsPinned).toBe(false)
    expect(wrapper.find('[data-testid=node-settings-rail]').exists()).toBe(true)

    await wrapper.get('[data-testid=node-settings-close]').trigger('click')
    expect(settings.nodeSettingsOpen).toBe(false)
    expect(column().exists()).toBe(false)
    expect(wrapper.find('[data-testid=node-settings-rail]').exists()).toBe(false)

    await wrapper.get('[data-testid=toggle-node-settings]').trigger('click')
    expect(settings.nodeSettingsOpen).toBe(true)
    expect(column().exists()).toBe(true)
    // It comes back as it was: folded to the edge.
    expect(wrapper.find('[data-testid=node-settings-rail]').exists()).toBe(true)
  })
})
