import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SegmentComposer from '~/components/SegmentComposer.vue'
import type { SegmentNode } from '~/lib/flow/types'
import type { MessageBlock } from '~/lib/workspace'
import { useGenerationStore } from '~/stores/generation'
import { useWorkspaceStore } from '~/stores/workspace'
import { createFakeServices } from '../unit/fakes'
import { mountInApp } from './mount'

enableAutoUnmount(afterEach)

/** The default session's segment, its last reply holding `reply`. */
function setup(reply = '') {
  const services = createFakeServices()
  const workspace = useWorkspaceStore()
  workspace.replaceAll([])
  const session = workspace.activeSession
  const segment = session.flow.nodes.find((n): n is SegmentNode => n.kind === 'segment')!
  const block = segment.blocks.at(-1) as MessageBlock
  if (reply) workspace.updateMessage(session.id, segment.id, block.id, { content: reply })
  const mount = () => mountInApp(SegmentComposer, { sessionId: session.id, segment })
  return { ...services, session, segment, block, mount }
}

describe('SegmentComposer', () => {
  beforeEach(() => {
    useGenerationStore().runs = {}
  })

  it('offers no Regenerate before there is a reply', async () => {
    const { mount } = setup()
    const wrapper = await mount()

    expect(wrapper.get('[data-testid=send]').text()).toBe('Send')
    expect(wrapper.find('[data-testid=composer-regenerate]').exists()).toBe(false)
  })

  it('regenerates the last reply from beside Continue, keeping the one before', async () => {
    const { llm, segment, block, mount } = setup('Old answer')
    llm.generate.mockImplementation(async ({ onText }) => {
      onText('New answer')
      return { stopReason: 'eosFound' }
    })
    const wrapper = await mount()
    const buttons = wrapper.findAll('[data-testid=composer-regenerate], [data-testid=send]')

    expect(buttons.map(button => button.attributes('data-testid'))).toEqual(['composer-regenerate', 'send'])
    expect(buttons[1]!.text()).toBe('Continue')

    await buttons[0]!.trigger('click')
    await vi.waitFor(() => expect(useGenerationStore().runs[segment.id]?.status).toBe('done'))
    await flushPromises()

    expect(llm.generate).toHaveBeenCalledWith(expect.not.objectContaining({ prefill: expect.anything() }))
    expect(block).toMatchObject({ content: 'New answer', versions: ['Old answer'] })
  })

  it('hides Regenerate while a reply is being written', async () => {
    const { session, segment, block, mount } = setup('Old answer')
    useGenerationStore().runs[segment.id] = { status: 'running', sessionId: session.id, blockId: block.id, version: 0, versions: 1, startedAt: 1 }
    const wrapper = await mount()

    expect(wrapper.find('[data-testid=stop]').exists()).toBe(true)
    expect(wrapper.find('[data-testid=composer-regenerate]').exists()).toBe(false)
  })
})
