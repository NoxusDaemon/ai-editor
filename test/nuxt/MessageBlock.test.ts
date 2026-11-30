import { flushPromises } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import MessageBlock from '~/components/MessageBlock.vue'
import PromptEditor from '~/components/PromptEditor.vue'
import SegmentBlocks from '~/components/SegmentBlocks.vue'
import type { SegmentNode } from '~/lib/flow/types'
import type { MessageBlock as Message } from '~/lib/workspace'
import { useGenerationStore } from '~/stores/generation'
import { useWorkspaceStore } from '~/stores/workspace'
import { createFakeServices } from '../unit/fakes'
import { mountInApp } from './mount'

/** The default session's reply block, holding `texts` as its versions with the last one shown. */
function setup(...texts: string[]) {
  const services = createFakeServices()
  const workspace = useWorkspaceStore()
  workspace.replaceAll([])
  const session = workspace.activeSession
  const segment = session.flow.nodes.find((n): n is SegmentNode => n.kind === 'segment')!
  const block = segment.blocks.at(-1) as Message
  texts.forEach((text, i) => i === 0
    ? workspace.updateMessage(session.id, segment.id, block.id, { content: text })
    : workspace.newVersion(session.id, segment.id, block.id, text))
  const mount = () => mountInApp(MessageBlock, { sessionId: session.id, segmentId: segment.id, block })
  return { ...services, workspace, session, segment, block, mount }
}

describe('MessageBlock versions', () => {
  beforeEach(() => {
    useGenerationStore().runs = {}
  })

  it('shows no switcher while a block has one version', async () => {
    const { mount } = setup('Only reply')
    const wrapper = await mount()

    expect(wrapper.find('[data-testid=versions]').exists()).toBe(false)
    expect(wrapper.find('[data-testid=remove-version]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('switches between kept versions', async () => {
    const { block, mount } = setup('First', 'Second', 'Third')
    const wrapper = await mount()
    const label = () => wrapper.get('[data-testid=version-label]').text()
    const previous = () => wrapper.get('[data-testid=previous-version]')
    const next = () => wrapper.get('[data-testid=next-version]')

    expect(label()).toBe('3 / 3')
    expect(next().attributes('disabled')).toBeDefined()

    await previous().trigger('click')
    expect([label(), block.content]).toEqual(['2 / 3', 'Second'])
    await previous().trigger('click')
    expect([label(), block.content]).toEqual(['1 / 3', 'First'])
    expect(previous().attributes('disabled')).toBeDefined()

    await next().trigger('click')
    expect([label(), block.content]).toEqual(['2 / 3', 'Second'])
    wrapper.unmount()
  })

  it('deletes the version shown, keeping the others', async () => {
    const { block, mount } = setup('First', 'Second')
    const wrapper = await mount()

    await wrapper.get('[data-testid=remove-version]').trigger('click')

    expect(block.content).toBe('First')
    expect(wrapper.find('[data-testid=versions]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('keeps the reply when regenerating, and shows the new one', async () => {
    const { llm, segment, block, mount } = setup('Old answer')
    llm.generate.mockImplementation(async ({ onText }) => {
      onText('New answer')
      return { stopReason: 'eosFound' }
    })
    const wrapper = await mount()

    await wrapper.get('[data-testid=regenerate]').trigger('click')
    await vi.waitFor(() => expect(useGenerationStore().runs[segment.id]?.status).toBe('done'))
    await flushPromises()

    expect(block).toMatchObject({ content: 'New answer', versions: ['Old answer'] })
    expect(wrapper.get('[data-testid=version-label]').text()).toBe('2 / 2')
    await wrapper.get('[data-testid=previous-version]').trigger('click')
    expect(block.content).toBe('Old answer')
    wrapper.unmount()
  })

  it('switches versions while a reply is being written, but doesn\'t delete one', async () => {
    const { session, segment, block } = setup('First', 'Second')
    useGenerationStore().runs[segment.id] = { status: 'running', sessionId: session.id, blockId: block.id, version: 1, versions: 2, startedAt: 1 }
    const wrapper = await mountInApp(SegmentBlocks, { sessionId: session.id, segment })
    const reply = () => wrapper.findAllComponents(MessageBlock).at(-1)!
    const badge = () => reply().get('[data-testid=generating]').text()

    expect(badge()).toBe('Generating')
    expect(reply().props('streaming')).toBe(true)
    expect(reply().get('[data-testid=remove-version]').attributes('disabled')).toBeDefined()

    await reply().get('[data-testid=previous-version]').trigger('click')
    await flushPromises()
    expect(block.content).toBe('First')
    // The earlier version can be read and edited; the badge says where the reply goes.
    expect(reply().props('streaming')).toBe(false)
    expect(badge()).toBe('Generating version 2')
    wrapper.unmount()
  })
})

describe('MessageBlock thinking', () => {
  beforeEach(() => {
    useGenerationStore().runs = {}
  })

  /** The editor of the reply's thinking. */
  const thoughts = (wrapper: Awaited<ReturnType<typeof mountInApp>>) => wrapper.get('[data-testid=reasoning]').findComponent(PromptEditor)

  it('shows a reply\'s thinking only with the version it came with', async () => {
    const { workspace, session, segment, block, mount } = setup('First', 'Second')
    workspace.updateMessage(session.id, segment.id, block.id, { reasoning: 'Thought it over' })
    const wrapper = await mount()

    expect(thoughts(wrapper).props('modelValue')).toBe('Thought it over')
    await wrapper.get('[data-testid=previous-version]').trigger('click')
    expect(wrapper.find('[data-testid=reasoning]').exists()).toBe(false)
    await wrapper.get('[data-testid=next-version]').trigger('click')
    expect(thoughts(wrapper).props('modelValue')).toBe('Thought it over')
    wrapper.unmount()
  })

  it('edits and deletes the thinking, as edits that can be undone', async () => {
    const { workspace, session, segment, block, mount } = setup('Answer')
    workspace.updateMessage(session.id, segment.id, block.id, { reasoning: 'A wrong idea. A good one.' })
    const wrapper = await mount()

    // Emptied to write it again, it stays to write in.
    thoughts(wrapper).vm.$emit('update:modelValue', '')
    await flushPromises()
    expect(block).not.toHaveProperty('reasoning')
    thoughts(wrapper).vm.$emit('update:modelValue', 'A good one.')
    expect(block.reasoning).toBe('A good one.')

    await wrapper.get('[data-testid=remove-reasoning]').trigger('click')
    expect(block).not.toHaveProperty('reasoning')
    expect(wrapper.find('[data-testid=reasoning]').exists()).toBe(false)
    workspace.undo(session.id)
    expect(workspace.findBlock(session.id, segment.id, block.id, 'message')!.reasoning).toBe('A good one.')
    wrapper.unmount()
  })

  it('adds thinking to a reply that had none', async () => {
    const { block, mount } = setup('Answer')
    const wrapper = await mount()
    expect(wrapper.find('[data-testid=reasoning]').exists()).toBe(false)

    await wrapper.get('[data-testid=add-reasoning]').trigger('click')
    expect(wrapper.find('[data-testid=add-reasoning]').exists()).toBe(false)
    thoughts(wrapper).vm.$emit('update:modelValue', 'First, list the facts.')
    expect(block.reasoning).toBe('First, list the facts.')
    wrapper.unmount()
  })

  it('continues thinking from the caret, writing the reply again as a new version', async () => {
    const { llm, workspace, session, segment, block, mount } = setup('Old answer')
    workspace.updateMessage(session.id, segment.id, block.id, { reasoning: 'Paris? No, wait.' })
    llm.generate.mockImplementation(async ({ onText, onReasoning }) => {
      onReasoning?.(' It is Lyon.')
      onText('Lyon.')
      return { stopReason: 'eosFound' }
    })
    const wrapper = await mount()

    thoughts(wrapper).vm.$emit('continue', 'Paris?')
    await vi.waitFor(() => expect(useGenerationStore().runs[segment.id]?.status).toBe('done'))

    expect(llm.generate).toHaveBeenCalledWith(expect.objectContaining({ reasoning: 'Paris?', thinking: true }))
    expect(llm.generate.mock.calls[0]![0]).not.toHaveProperty('prefill')
    expect(block).toMatchObject({ content: 'Lyon.', reasoning: 'Paris? It is Lyon.', versions: [{ content: 'Old answer', reasoning: 'Paris? No, wait.' }] })
    wrapper.unmount()
  })

  it('thinks afresh on Regenerate', async () => {
    const { llm, workspace, session, segment, block, mount } = setup('Old answer')
    workspace.updateMessage(session.id, segment.id, block.id, { reasoning: 'Old thoughts' })
    const wrapper = await mount()

    await wrapper.get('[data-testid=regenerate]').trigger('click')
    await vi.waitFor(() => expect(useGenerationStore().runs[segment.id]?.status).toBe('done'))

    expect(llm.generate.mock.calls[0]![0]).not.toHaveProperty('reasoning')
    expect(llm.generate.mock.calls[0]![0]).not.toHaveProperty('prefill')
    wrapper.unmount()
  })
})
