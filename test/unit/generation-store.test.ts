import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createConversationFlow } from '~/lib/flow/templates'
import { createBlock, createSession, VERSION_LIMIT, versionCount, versionsOf, type MessageBlock } from '~/lib/workspace'
import type { GenerateRequest } from '~/services/llm'
import { useGenerationStore } from '~/stores/generation'
import { useSettingsStore } from '~/stores/settings'
import { useWorkspaceStore } from '~/stores/workspace'
import { createFakeServices } from './fakes'

function setup() {
  const services = createFakeServices()
  const workspace = useWorkspaceStore()
  const generation = useGenerationStore()
  const session = workspace.activeSession
  const segment = session.flow.nodes.find(n => n.kind === 'segment')!
  const messages = () => workspace.findSegment(session.id, segment.id)!.blocks.filter((b): b is MessageBlock => b.kind === 'message')
  return { ...services, workspace, generation, session, segment, messages }
}

/** A generate() that streams the given fragments and then waits to be aborted, like a long reply. */
function streamUntilAborted(fragments: string[]) {
  return async ({ onText, signal }: GenerateRequest) => {
    fragments.forEach(onText)
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))))
    return { stopReason: 'userStopped' }
  }
}

describe('generation store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('streams the reply into the empty assistant block', async () => {
    const { llm, generation, session, segment, messages } = setup()
    llm.generate.mockImplementation(async ({ onText }) => {
      onText('Hello')
      onText(', world')
      return { stopReason: 'eosFound', tokensPerSecond: 42, predictedTokens: 3 }
    })

    await generation.send(session.id, segment.id)

    expect(llm.generate).toHaveBeenCalledWith(expect.objectContaining({
      messages: [{ role: 'user', content: 'Who are you, and what can you do?' }]
    }))
    expect(messages().at(-1)).toMatchObject({ role: 'assistant', content: 'Hello, world' })
    expect(generation.runs[segment.id]).toMatchObject({ status: 'done', stats: { tokensPerSecond: 42 } })
  })

  it('fills in placeholders and adds the system prompts the segment inherits', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const start = session.flow.nodes.find(n => n.kind === 'start')!
    workspace.updateNode(session.id, start.id, { input: 'Ada' })
    workspace.updateFlowSettings(session.id, { system: 'Be brief.' })
    const group = workspace.groupNodes(session.id, [segment.id])!
    workspace.updateNode(session.id, group.id, { system: 'Talking to {{input}}.' })
    workspace.updateMessage(session.id, segment.id, messages().find(m => m.role === 'user')!.id, { content: 'Greet {{upper(input)}}' })

    await generation.send(session.id, segment.id)

    expect(llm.generate).toHaveBeenCalledWith(expect.objectContaining({
      messages: [{ role: 'system', content: 'Be brief.\n\nTalking to Ada.' }, { role: 'user', content: 'Greet ADA' }]
    }))
  })

  it('gives Send the memory and knowledge the segment gets in a run', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    workspace.updateMessage(session.id, segment.id, messages().find(m => m.role === 'user')!.id, { content: 'What is a sprocket?' })
    const notes = workspace.addNode(session.id, 'memory', { x: 0, y: 300 })!
    workspace.updateNode(session.id, notes.id, { title: 'Definitions', content: 'A sprocket is a toothed wheel.' })
    const docs = workspace.addNode(session.id, 'knowledge', { x: 300, y: 300 })!
    workspace.updateNode(session.id, docs.id, {
      title: 'Handbook',
      placement: 'message',
      instructions: 'Use these passages.',
      documents: [{ id: 'd', name: 'Parts', text: 'Sprockets drive the chain on every bike we sell.\n\nPulleys lift heavy loads with ropes in the shop.' }],
      chunkSize: 50,
      chunkOverlap: 0,
      topK: 1
    })
    workspace.connect(session.id, { source: notes.id, sourceHandle: 'ctx', target: segment.id })
    workspace.connect(session.id, { source: docs.id, sourceHandle: 'ctx', target: segment.id })

    await generation.send(session.id, segment.id)

    // The run input is empty, so the knowledge search uses the question instead.
    expect(llm.generate).toHaveBeenCalledWith(expect.objectContaining({
      messages: [
        { role: 'system', content: '## Definitions\nA sprocket is a toothed wheel.' },
        { role: 'user', content: 'Use these passages.\n\n[1] Parts\nSprockets drive the chain on every bike we sell.\n\nWhat is a sprocket?' }
      ]
    }))
    expect(generation.runs[segment.id]!.recalled!.map(item => [item.title, item.placement])).toEqual([['Definitions', 'system'], ['Handbook', 'message']])
  })

  it('refuses to send a placeholder it cannot fill in', async () => {
    const { llm, dialogs, workspace, generation, session, segment, messages } = setup()
    workspace.updateMessage(session.id, segment.id, messages().find(m => m.role === 'user')!.id, { content: 'Hi {{input +}}' })
    const before = messages().length

    await generation.send(session.id, segment.id)

    expect(llm.generate).not.toHaveBeenCalled()
    expect(dialogs.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Fix 1 problem before running' }))
    expect(messages()).toHaveLength(before)
  })

  it('appends a new assistant block when the conversation ends with a user message', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const assistant = messages().at(-1)!
    workspace.updateMessage(session.id, segment.id, assistant.id, { content: 'Earlier reply' })
    const followUp = workspace.addBlock(session.id, segment.id, 'user')!
    workspace.updateMessage(session.id, segment.id, followUp.id, { content: 'And then?' })
    llm.generate.mockImplementation(async ({ onText }) => {
      onText('Then this.')
      return { stopReason: 'eosFound' }
    })

    await generation.send(session.id, segment.id)

    expect(messages().map(m => [m.role, m.content]).slice(-3)).toEqual([
      ['assistant', 'Earlier reply'],
      ['user', 'And then?'],
      ['assistant', 'Then this.']
    ])
  })

  it('saves the model\'s reasoning with the reply, apart from its text', async () => {
    const { llm, generation, session, segment, messages } = setup()
    llm.generate.mockImplementation(async ({ onText, onReasoning }) => {
      onReasoning?.('\nLet me think…')
      onText('Answer')
      return { stopReason: 'eosFound' }
    })

    await generation.send(session.id, segment.id)

    expect(messages().at(-1)).toMatchObject({ content: 'Answer', reasoning: 'Let me think…' })
  })

  it('carries a reply on after its reasoning, which is sent along but never as part of the conversation', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const reply = messages().at(-1)!
    workspace.updateMessage(session.id, segment.id, reply.id, { content: 'Paris is', reasoning: 'Edited: France.' })

    await generation.send(session.id, segment.id)
    expect(llm.generate).toHaveBeenLastCalledWith(expect.objectContaining({ prefill: 'Paris is', reasoning: 'Edited: France.', thinking: false }))

    // Once the conversation goes on, the reply is sent as its text only.
    const followUp = workspace.addBlock(session.id, segment.id, 'user')!
    workspace.updateMessage(session.id, segment.id, followUp.id, { content: 'And Italy?' })
    await generation.send(session.id, segment.id)
    const request = llm.generate.mock.calls.at(-1)![0]
    expect(request.messages).toContainEqual({ role: 'assistant', content: 'Paris is' })
    expect(request).not.toHaveProperty('reasoning')
  })

  it('thinks on from reasoning with no reply yet, e.g. stopped part-way', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const reply = messages().at(-1)!
    workspace.updateMessage(session.id, segment.id, reply.id, { reasoning: 'First the facts, ' })
    llm.generate.mockImplementation(async ({ onText, onReasoning }) => {
      onReasoning?.(' then the answer.')
      onText('Done.')
      return { stopReason: 'eosFound' }
    })

    await generation.send(session.id, segment.id)

    expect(llm.generate).toHaveBeenCalledWith(expect.objectContaining({ reasoning: 'First the facts,', thinking: true }))
    expect(llm.generate.mock.calls[0]![0]).not.toHaveProperty('prefill')
    expect(messages().at(-1)).toMatchObject({ content: 'Done.', reasoning: 'First the facts, then the answer.' })
    expect(messages().at(-1)).not.toHaveProperty('versions')
  })

  it('keeps a new reply that was stopped while still thinking', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    workspace.removeBlock(session.id, segment.id, messages().at(-1)!.id)
    llm.generate.mockImplementation(async ({ onReasoning, signal }) => {
      onReasoning?.('Hmm')
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))))
      return { stopReason: 'userStopped' }
    })

    const sending = generation.send(session.id, segment.id)
    await vi.waitFor(() => expect(llm.generate).toHaveBeenCalled())
    generation.stop(segment.id)
    await sending

    expect(messages().at(-1)).toMatchObject({ role: 'assistant', content: '', reasoning: 'Hmm' })
  })

  it('continues from a point in the reasoning as a new version, or from the caret in the reply after all of it', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const reply = messages().at(-1)!
    workspace.updateMessage(session.id, segment.id, reply.id, { content: 'Old answer', reasoning: 'Step one. Step two.' })
    llm.generate.mockImplementation(async ({ onText }) => {
      onText(' rest')
      return { stopReason: 'eosFound' }
    })

    await generation.send(session.id, segment.id, { blockId: reply.id, reasoning: 'Step one. ' })
    expect(llm.generate).toHaveBeenLastCalledWith(expect.objectContaining({ reasoning: 'Step one.', thinking: true }))
    expect(messages().at(-1)).toMatchObject({
      content: ' rest',
      reasoning: 'Step one.',
      versions: [{ content: 'Old answer', reasoning: 'Step one. Step two.' }]
    })

    await generation.send(session.id, segment.id, { blockId: reply.id, prefix: '' })
    expect(llm.generate).toHaveBeenLastCalledWith(expect.objectContaining({ reasoning: 'Step one.', thinking: false }))
    expect(llm.generate.mock.calls.at(-1)![0]).not.toHaveProperty('prefill')
    expect(messages().at(-1)).toMatchObject({ content: ' rest', reasoning: 'Step one.' })
    expect(versionCount(messages().at(-1)!)).toBe(3)
  })

  it('refuses to send when there is no prompt', async () => {
    const { llm, dialogs, workspace, generation } = setup()
    const empty = createSession({ flow: createConversationFlow([createBlock('assistant')]) })
    workspace.replaceAll([empty])

    await generation.send(empty.id, empty.flow.nodes[1]!.id)

    expect(llm.generate).not.toHaveBeenCalled()
    expect(dialogs.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Nothing to send' }))
  })

  it('reports failures and removes the empty block it created', async () => {
    const { llm, dialogs, workspace, generation, session, segment, messages } = setup()
    workspace.removeBlock(session.id, segment.id, messages().at(-1)!.id) // conversation now ends with the user
    llm.generate.mockRejectedValue(new Error('LM Studio is not reachable'))

    await generation.send(session.id, segment.id)

    expect(messages().at(-1)!.role).toBe('user')
    expect(generation.runs[segment.id]).toMatchObject({ status: 'error', error: 'LM Studio is not reachable' })
    expect(dialogs.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Run failed', description: 'LM Studio is not reachable', color: 'error' }))
  })

  it('stops on request and keeps what was generated so far', async () => {
    const { llm, generation, session, segment, messages } = setup()
    llm.generate.mockImplementation(streamUntilAborted(['Once upon', ' a time']))

    const sending = generation.send(session.id, segment.id)
    expect(generation.isRunning(segment.id)).toBe(true)
    await vi.waitFor(() => expect(llm.generate).toHaveBeenCalled())
    generation.toggle(session.id, segment.id)
    await sending

    expect(generation.runs[segment.id]!.status).toBe('stopped')
    expect(messages().at(-1)!.content).toBe('Once upon a time')
  })

  it('carries a stopped reply on in the same block when sent again', async () => {
    const { llm, generation, session, segment, messages } = setup()
    llm.generate.mockImplementationOnce(streamUntilAborted(['Once upon', ' a time ']))
    const sending = generation.send(session.id, segment.id)
    await vi.waitFor(() => expect(llm.generate).toHaveBeenCalled())
    generation.stop(segment.id)
    await sending
    const count = messages().length
    llm.generate.mockImplementationOnce(async ({ onText }) => {
      onText(' there was a fox.')
      return { stopReason: 'eosFound' }
    })

    await generation.send(session.id, segment.id)

    expect(llm.generate).toHaveBeenLastCalledWith(expect.objectContaining({
      prefill: 'Once upon a time',
      messages: [{ role: 'user', content: 'Who are you, and what can you do?' }]
    }))
    expect(messages()).toHaveLength(count)
    expect(messages().at(-1)!.content).toBe('Once upon a time there was a fox.')
    // Carrying a reply on replaces nothing, so it stays one version.
    expect(messages().at(-1)).not.toHaveProperty('versions')
  })

  it('continues a reply from the caret as a new version, keeping the reply as it was', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const reply = messages().at(-1)!
    workspace.updateMessage(session.id, segment.id, reply.id, { content: 'Paris is the capital. It is small.' })
    workspace.checkpoint(session.id)
    llm.generate.mockImplementation(async ({ onText }) => {
      onText(' It is large.')
      return { stopReason: 'eosFound' }
    })

    await generation.send(session.id, segment.id, { blockId: reply.id, prefix: 'Paris is the capital.' })

    expect(llm.generate).toHaveBeenCalledWith(expect.objectContaining({ prefill: 'Paris is the capital.' }))
    expect(messages().at(-1)).toMatchObject({ content: 'Paris is the capital. It is large.', versions: ['Paris is the capital. It is small.'] })
    // Undo goes back to before the new version.
    workspace.undo(session.id)
    expect(messages().at(-1)!.content).toBe('Paris is the capital. It is small.')
    expect(messages().at(-1)).not.toHaveProperty('versions')
  })

  it('regenerates a reply from scratch, keeping the earlier one as a version', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const reply = messages().at(-1)!
    workspace.updateMessage(session.id, segment.id, reply.id, { content: 'Old answer' })
    llm.generate.mockImplementation(async ({ onText }) => {
      onText('New answer')
      return { stopReason: 'eosFound' }
    })

    await generation.send(session.id, segment.id, { blockId: reply.id, prefix: '' })

    expect(llm.generate).toHaveBeenCalledWith(expect.not.objectContaining({ prefill: expect.anything() }))
    expect(messages().at(-1)).toMatchObject({ content: 'New answer', versions: ['Old answer'] })
    expect(generation.runs[segment.id]).toMatchObject({ status: 'done', version: 1, versions: 2 })

    llm.generate.mockImplementation(async ({ onText }) => {
      onText('Newest answer')
      return { stopReason: 'eosFound' }
    })
    await generation.send(session.id, segment.id, { blockId: reply.id, prefix: '' })
    expect(messages().at(-1)).toMatchObject({ content: 'Newest answer', versions: ['Old answer', 'New answer'] })

    workspace.undo(session.id)
    expect(messages().at(-1)).toMatchObject({ content: 'New answer', versions: ['Old answer'] })
    workspace.redo(session.id)
    expect(messages().at(-1)).toMatchObject({ content: 'Newest answer', versions: ['Old answer', 'New answer'] })
  })

  it('carries the conversation on from the version shown', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const reply = messages().at(-1)!
    workspace.updateMessage(session.id, segment.id, reply.id, { content: 'Old answer' })
    llm.generate.mockImplementation(async ({ onText }) => {
      onText('New answer')
      return { stopReason: 'eosFound' }
    })
    await generation.send(session.id, segment.id, { blockId: reply.id, prefix: '' })

    workspace.showVersion(session.id, segment.id, reply.id, 0)
    const followUp = workspace.addBlock(session.id, segment.id, 'user')!
    workspace.updateMessage(session.id, segment.id, followUp.id, { content: 'Why?' })
    await generation.send(session.id, segment.id)

    expect(llm.generate).toHaveBeenLastCalledWith(expect.objectContaining({
      messages: [
        { role: 'user', content: 'Who are you, and what can you do?' },
        { role: 'assistant', content: 'Old answer' },
        { role: 'user', content: 'Why?' }
      ]
    }))
    expect(messages().find(m => m.id === reply.id)).toMatchObject({ content: 'Old answer', versions: ['New answer'], version: 0 })
  })

  it('regenerates from an earlier version as a new last version', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const reply = messages().at(-1)!
    workspace.updateMessage(session.id, segment.id, reply.id, { content: 'Second' })
    workspace.newVersion(session.id, segment.id, reply.id, 'Third')
    workspace.showVersion(session.id, segment.id, reply.id, 0)
    llm.generate.mockImplementation(async ({ onText }) => {
      onText('Fourth')
      return { stopReason: 'eosFound' }
    })

    await generation.send(session.id, segment.id, { blockId: reply.id, prefix: '' })

    expect(messages().at(-1)).toMatchObject({ content: 'Fourth', versions: ['Second', 'Third'] })
  })

  it('keeps a stopped regeneration\'s text as a new version', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const reply = messages().at(-1)!
    workspace.updateMessage(session.id, segment.id, reply.id, { content: 'Old answer' })
    llm.generate.mockImplementation(streamUntilAborted(['Half a']))

    const sending = generation.send(session.id, segment.id, { blockId: reply.id, prefix: '' })
    await vi.waitFor(() => expect(messages().at(-1)!.content).toBe('Half a'))
    generation.stop(segment.id)
    await sending

    expect(generation.runs[segment.id]!.status).toBe('stopped')
    expect(messages().at(-1)).toMatchObject({ content: 'Half a', versions: ['Old answer'] })
  })

  it('goes back to the earlier reply when a regeneration is stopped before any text', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const reply = messages().at(-1)!
    workspace.updateMessage(session.id, segment.id, reply.id, { content: 'Second' })
    workspace.newVersion(session.id, segment.id, reply.id, 'Third')
    workspace.showVersion(session.id, segment.id, reply.id, 0)
    llm.generate.mockImplementation(streamUntilAborted([]))

    const sending = generation.send(session.id, segment.id, { blockId: reply.id, prefix: '' })
    await vi.waitFor(() => expect(llm.generate).toHaveBeenCalled())
    // While it waits for the model, the new, empty version is shown.
    expect(messages().at(-1)).toMatchObject({ content: '', versions: ['Second', 'Third'] })
    generation.stop(segment.id)
    await sending

    expect(messages().at(-1)).toMatchObject({ content: 'Second', versions: ['Third'], version: 0 })
  })

  it('goes back to the earlier reply when a regeneration fails before any text', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const reply = messages().at(-1)!
    workspace.updateMessage(session.id, segment.id, reply.id, { content: 'Old answer' })
    llm.generate.mockRejectedValue(new Error('LM Studio is not reachable'))

    await generation.send(session.id, segment.id, { blockId: reply.id, prefix: 'Old' })

    expect(generation.runs[segment.id]!.status).toBe('error')
    expect(messages().at(-1)!.content).toBe('Old answer')
    expect(messages().at(-1)).not.toHaveProperty('versions')
  })

  it('stops a regeneration when it is undone, without writing over the earlier reply', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const reply = messages().at(-1)!
    workspace.updateMessage(session.id, segment.id, reply.id, { content: 'Old answer' })
    let signal: AbortSignal | undefined
    let write: ((delta: string) => void) | undefined
    llm.generate.mockImplementation(async (request) => {
      signal = request.signal
      write = request.onText
      return streamUntilAborted(['Part'])(request)
    })

    const sending = generation.send(session.id, segment.id, { blockId: reply.id, prefix: '' })
    await vi.waitFor(() => expect(messages().at(-1)!.content).toBe('Part'))
    workspace.undo(session.id)
    expect(signal?.aborted).toBe(true)
    write?.(' and more')
    await sending

    expect(generation.runs[segment.id]!.status).toBe('stopped')
    expect(messages().at(-1)!.content).toBe('Old answer')
    expect(messages().at(-1)).not.toHaveProperty('versions')
    // Redo brings the stopped reply back as it was when undone.
    workspace.redo(session.id)
    expect(messages().at(-1)).toMatchObject({ content: 'Part', versions: ['Old answer'] })
  })

  it('keeps writing a reply into its own version while another one is shown and edited', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const reply = messages().at(-1)!
    workspace.updateMessage(session.id, segment.id, reply.id, { content: 'Old answer' })
    let write: ((delta: string) => void) | undefined
    llm.generate.mockImplementation(async (request) => {
      write = request.onText
      return streamUntilAborted(['Part'])(request)
    })

    const sending = generation.send(session.id, segment.id, { blockId: reply.id, prefix: '' })
    await vi.waitFor(() => expect(messages().at(-1)!.content).toBe('Part'))
    workspace.showVersion(session.id, segment.id, reply.id, 0)
    workspace.updateMessage(session.id, segment.id, reply.id, { content: 'Old answer, edited' })
    write?.(' and more')
    await vi.waitFor(() => expect(messages().at(-1)!.versions).toEqual(['Part and more']))
    expect(generation.isRunning(segment.id)).toBe(true)
    expect(messages().at(-1)).toMatchObject({ content: 'Old answer, edited', version: 0 })

    workspace.showVersion(session.id, segment.id, reply.id, 1)
    write?.(', still')
    await vi.waitFor(() => expect(messages().at(-1)!.content).toBe('Part and more, still'))
    generation.stop(segment.id)
    await sending

    expect(generation.runs[segment.id]!.status).toBe('stopped')
    expect(messages().at(-1)).toMatchObject({ content: 'Part and more, still', versions: ['Old answer, edited'] })
  })

  it('keeps writing when a switch made meanwhile is undone, and stops when the new version is', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const reply = messages().at(-1)!
    workspace.updateMessage(session.id, segment.id, reply.id, { content: 'Old answer' })
    let signal: AbortSignal | undefined
    let write: ((delta: string) => void) | undefined
    llm.generate.mockImplementation(async (request) => {
      signal = request.signal
      write = request.onText
      return streamUntilAborted(['Part'])(request)
    })

    const sending = generation.send(session.id, segment.id, { blockId: reply.id, prefix: '' })
    await vi.waitFor(() => expect(messages().at(-1)!.content).toBe('Part'))
    workspace.showVersion(session.id, segment.id, reply.id, 0)
    workspace.undo(session.id)
    expect(signal?.aborted).toBe(false)
    write?.(' and more')
    await vi.waitFor(() => expect(messages().at(-1)!.content).toBe('Part and more'))

    workspace.undo(session.id)
    expect(signal?.aborted).toBe(true)
    await sending
    expect(messages().at(-1)!.content).toBe('Old answer')
    expect(messages().at(-1)).not.toHaveProperty('versions')
  })

  it('stops a regeneration when it is undone, even with VERSION_LIMIT versions', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const reply = messages().at(-1)!
    const texts = Array.from({ length: VERSION_LIMIT }, (_, i) => `Reply ${i + 1}`)
    workspace.updateMessage(session.id, segment.id, reply.id, { content: texts[0]! })
    for (const text of texts.slice(1)) workspace.newVersion(session.id, segment.id, reply.id, text)
    let signal: AbortSignal | undefined
    let write: ((delta: string) => void) | undefined
    llm.generate.mockImplementation(async (request) => {
      signal = request.signal
      write = request.onText
      return streamUntilAborted(['Part'])(request)
    })

    const sending = generation.send(session.id, segment.id, { blockId: reply.id, prefix: '' })
    await vi.waitFor(() => expect(messages().at(-1)!.content).toBe('Part'))
    // The oldest made room, so the block has as many versions as before.
    expect(versionCount(messages().at(-1)!)).toBe(VERSION_LIMIT)
    // Past the undo history's limit too, an edit and its undo leave the reply going.
    workspace.addBlock(session.id, segment.id, 'user')
    workspace.undo(session.id)
    expect(signal?.aborted).toBe(false)

    workspace.undo(session.id)
    expect(signal?.aborted).toBe(true)
    write?.(' and more')
    await sending
    expect(versionsOf(messages().at(-1)!)).toEqual(texts)
  })

  it('takes back an empty new version without changing the version shown meanwhile', async () => {
    const { llm, workspace, generation, session, segment, messages } = setup()
    const reply = messages().at(-1)!
    workspace.updateMessage(session.id, segment.id, reply.id, { content: 'Second' })
    workspace.newVersion(session.id, segment.id, reply.id, 'Third')
    workspace.showVersion(session.id, segment.id, reply.id, 0)
    llm.generate.mockImplementation(streamUntilAborted([]))

    const sending = generation.send(session.id, segment.id, { blockId: reply.id, prefix: '' })
    await vi.waitFor(() => expect(llm.generate).toHaveBeenCalled())
    workspace.showVersion(session.id, segment.id, reply.id, 1)
    workspace.updateMessage(session.id, segment.id, reply.id, { content: 'Third, edited' })
    generation.stop(segment.id)
    await sending

    expect(messages().at(-1)).toEqual(expect.objectContaining({ content: 'Third, edited', versions: ['Second'] }))
    expect(messages().at(-1)).not.toHaveProperty('version')
  })

  it('cancels the run when its session is deleted', async () => {
    const { llm, workspace, generation, session, segment } = setup()
    let signal: AbortSignal | undefined
    llm.generate.mockImplementation(async (request) => {
      signal = request.signal
      return streamUntilAborted([])(request)
    })

    const sending = generation.send(session.id, segment.id)
    await vi.waitFor(() => expect(llm.generate).toHaveBeenCalled())
    workspace.addSession()
    workspace.deleteSession(session.id)
    await sending

    expect(signal?.aborted).toBe(true)
    expect(generation.runs[segment.id]).toBeUndefined()
  })

  it('stops the run when its session is archived, keeping it for when the session is opened again', async () => {
    const { llm, workspace, generation, session, segment } = setup()
    let signal: AbortSignal | undefined
    llm.generate.mockImplementation(async (request) => {
      signal = request.signal
      return streamUntilAborted([])(request)
    })

    const sending = generation.send(session.id, segment.id)
    await vi.waitFor(() => expect(llm.generate).toHaveBeenCalled())
    workspace.archiveSession(session.id)
    await sending

    expect(signal?.aborted).toBe(true)
    expect(generation.runs[segment.id]!.status).toBe('stopped')
  })

  it('remembers the model for new sessions', async () => {
    const { workspace, generation, session, segment } = setup()
    workspace.setModel(session.id, 'qwen3-8b')

    await generation.send(session.id, segment.id)

    expect(useSettingsStore().defaultModel).toBe('qwen3-8b')
    expect(workspace.addSession().model).toBe('qwen3-8b')
  })

  it('loads the model list and reports connection problems', async () => {
    const { llm, generation } = setup()
    llm.listModels.mockResolvedValueOnce([{ label: 'Qwen', value: 'qwen' }])
    await generation.loadModels()
    expect(generation).toMatchObject({ modelsStatus: 'ready', models: [{ value: 'qwen' }] })

    llm.listModels.mockRejectedValueOnce(new Error('ECONNREFUSED'))
    await generation.loadModels()
    expect(generation.modelsStatus).toBe('error')
    expect(generation.modelsError).toContain('ECONNREFUSED')
  })
})
