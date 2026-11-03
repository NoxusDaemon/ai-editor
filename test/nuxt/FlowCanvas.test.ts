import { flushPromises } from '@vue/test-utils'
import { beforeEach, describe, expect, it } from 'vitest'
import FlowCanvas from '~/components/flow/FlowCanvas.vue'
import { useWorkspaceStore } from '~/stores/workspace'
import { mountInApp } from './mount'

describe('flow canvas', () => {
  beforeEach(() => {
    useWorkspaceStore().replaceAll([])
  })

  it('shows memory connections as soon as they are made, and keeps them as more are made', async () => {
    const workspace = useWorkspaceStore()
    const session = workspace.activeSession
    const segment = session.flow.nodes.find(n => n.kind === 'segment')!
    const facts = workspace.addNode(session.id, 'memory', { x: 0, y: 300 })!
    const guide = workspace.addNode(session.id, 'memory', { x: 300, y: 300 })!
    const wrapper = await mountInApp(FlowCanvas, { session })
    const canvas = wrapper.findComponent(FlowCanvas)
    const shown = () => (canvas.vm as unknown as { vueFlow: { getEdges: { value: { id: string }[] } } }).vueFlow.getEdges.value.map(edge => edge.id).sort()
    const stored = () => workspace.findFlow(session.id)!.edges.map(edge => edge.id).sort()

    workspace.connect(session.id, { source: facts.id, sourceHandle: 'ctx', target: segment.id })
    await flushPromises()
    expect(shown()).toEqual(stored())

    workspace.connect(session.id, { source: guide.id, sourceHandle: 'ctx', target: segment.id })
    await flushPromises()
    expect(shown()).toHaveLength(4)
    expect(shown()).toEqual(stored())
    wrapper.unmount()
  })
})
