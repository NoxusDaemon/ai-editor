import { flushPromises } from '@vue/test-utils'
import { beforeEach, describe, expect, it } from 'vitest'
import FlowView from '~/components/flow/FlowView.vue'
import { useFlowRunStore } from '~/stores/flowRun'
import { useFlowViewStore } from '~/stores/flowView'
import { useWorkspaceStore } from '~/stores/workspace'
import { mountInApp } from './mount'

describe('flow view', () => {
  beforeEach(() => {
    useWorkspaceStore().replaceAll([])
    useFlowViewStore().runPanelOpen = false
  })

  it('opens the run panel, with its list of saved runs, when a saved run is shown', async () => {
    const workspace = useWorkspaceStore()
    const session = workspace.activeSession
    const view = useFlowViewStore()
    const wrapper = await mountInApp(FlowView, { session })
    expect(wrapper.find('[data-testid=run-history]').exists()).toBe(false)

    // What restoring the latest saved run does after the workspace opens.
    useFlowRunStore().runs[session.id] = {
      id: 'saved',
      sessionId: session.id,
      status: 'done',
      input: 'Hello',
      startedAt: 1,
      finishedAt: 2,
      steps: [],
      state: { vars: {}, nodes: {}, transcript: [] },
      output: 'Saved reply',
      waitingNodeId: null
    }
    await flushPromises()

    expect(view.runPanelOpen).toBe(true)
    expect(wrapper.find('[data-testid=run-history]').exists()).toBe(true)
    wrapper.unmount()
  })
})
