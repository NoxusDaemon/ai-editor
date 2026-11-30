import { describe, expect, it } from 'vitest'
import { createConversationFlow, FLOW_TEMPLATES } from '~/lib/flow/templates'
import { createNode } from '~/lib/flow/types'
import {
  createBlock,
  createDefaultSession,
  createSession,
  createSnippet,
  duplicateSession,
  hasPrompt,
  nextSessionTitle,
  planGeneration,
  sessionHasContent,
  shownVersion,
  VERSION_LIMIT,
  versionCount,
  versionsOf,
  withNewVersion,
  withoutNewVersion,
  withoutVersion,
  withVersionShown,
  withVersionText,
  type Block,
  type MessageBlock,
  type Session
} from '~/lib/workspace'

const message = (role: 'system' | 'user' | 'assistant', content: string): Block => createBlock(role, content)
const segmentOf = (session: Session) => session.flow.nodes.find(n => n.kind === 'segment')!
const sessionWith = (blocks: Block[]) => createSession({ flow: createConversationFlow(blocks) })

describe('planGeneration', () => {
  it('fills a trailing empty assistant block', () => {
    const target = message('assistant', '')
    expect(planGeneration([createBlock('snippets'), message('system', 'Be brief'), message('user', 'Hi'), target])).toEqual({
      messages: [{ role: 'system', content: 'Be brief' }, { role: 'user', content: 'Hi' }],
      targetBlockId: target.id,
      prefill: '',
      reasoning: '',
      thinking: false,
      newVersion: false
    })
  })

  it('carries on a trailing assistant block that already has text, such as a stopped reply', () => {
    const target = message('assistant', 'Once upon a time ')
    expect(planGeneration([message('user', 'Tell a story'), target])).toEqual({
      messages: [{ role: 'user', content: 'Tell a story' }],
      targetBlockId: target.id,
      prefill: 'Once upon a time',
      reasoning: '',
      thinking: false,
      newVersion: false
    })
  })

  it('appends a reply when the conversation ends with a user message', () => {
    const plan = planGeneration([message('user', 'Hi'), message('assistant', 'Hello'), message('user', 'More')])
    expect(plan).toMatchObject({ targetBlockId: null, prefill: '' })
    expect(plan.messages).toHaveLength(3)
  })

  it('carries on a reply from a point in its text, sending only what comes before it', () => {
    const reply = message('assistant', 'Paris is the capital. It has a river.')
    const plan = planGeneration([message('user', 'About France?'), reply, message('user', 'And Spain?')], { blockId: reply.id, prefix: 'Paris is the capital.\n\n' })
    expect(plan).toEqual({
      messages: [{ role: 'user', content: 'About France?' }],
      targetBlockId: reply.id,
      prefill: 'Paris is the capital.\n\n',
      reasoning: '',
      thinking: false,
      newVersion: true
    })
  })

  it('skips snippets and empty messages', () => {
    expect(planGeneration([message('system', '   '), createBlock('snippets'), message('user', 'Hi')]).messages).toEqual([{ role: 'user', content: 'Hi' }])
  })

  it('reports when there is nothing to send', () => {
    expect(hasPrompt(planGeneration([message('assistant', '')]))).toBe(false)
    expect(hasPrompt(planGeneration([message('assistant', 'only me')]))).toBe(false)
  })

  it('writes a new version only when the reply replaces text', () => {
    const reply = message('assistant', 'Paris is the capital.  ')
    const blocks = [message('user', 'About France?'), reply]
    expect(planGeneration(blocks, { blockId: reply.id, prefix: '' }).newVersion).toBe(true)
    expect(planGeneration(blocks, { blockId: reply.id, prefix: 'Paris' }).newVersion).toBe(true)
    // Carrying on from the end, or filling in an empty block, replaces nothing.
    expect(planGeneration(blocks).newVersion).toBe(false)
    expect(planGeneration(blocks, { blockId: reply.id, prefix: 'Paris is the capital.\n' }).newVersion).toBe(false)
    const empty = message('assistant', '  ')
    expect(planGeneration([message('user', 'Hi'), empty], { blockId: empty.id, prefix: '' }).newVersion).toBe(false)
  })

  describe('with reasoning', () => {
    const thought = (content: string, reasoning: string): MessageBlock => ({ ...createBlock('assistant', content) as MessageBlock, reasoning })
    const question = message('user', 'Capital of France?')

    it('carries on the reply after all of its reasoning, which only the reply carried on sends', () => {
      const earlier = thought('Paris.', 'Easy one.')
      const reply = thought('It is', 'Think again.')
      const plan = planGeneration([question, earlier, message('user', 'Sure?'), reply])
      expect(plan).toMatchObject({ prefill: 'It is', reasoning: 'Think again.', thinking: false, newVersion: false })
      expect(plan.messages).toEqual([{ role: 'user', content: 'Capital of France?' }, { role: 'assistant', content: 'Paris.' }, { role: 'user', content: 'Sure?' }])
      // From the caret in the reply, and before all of it: the reasoning stays.
      expect(planGeneration([question, reply], { blockId: reply.id, prefix: '' })).toMatchObject({ prefill: '', reasoning: 'Think again.', thinking: false, newVersion: true })
    })

    it('thinks on from the end of reasoning that has no reply yet', () => {
      const reply = thought(' ', 'First the facts, ')
      expect(planGeneration([question, reply])).toMatchObject({ prefill: '', reasoning: 'First the facts,', thinking: true, newVersion: false })
    })

    it('thinks on from a point in the reasoning, writing the reply again as a new version', () => {
      const reply = thought('Lyon.', 'Paris? No, Lyon.')
      expect(planGeneration([question, reply], { blockId: reply.id, reasoning: 'Paris? ' })).toMatchObject({ prefill: '', reasoning: 'Paris?', thinking: true, newVersion: true })
      // From its end, and with no reply yet, it replaces nothing.
      const unanswered = thought('', 'Paris? No, Lyon.')
      expect(planGeneration([question, unanswered], { blockId: unanswered.id, reasoning: 'Paris? No, Lyon.' }).newVersion).toBe(false)
    })

    it('thinks afresh with no reasoning kept, as Regenerate does', () => {
      const reply = thought('Lyon.', 'Paris? No, Lyon.')
      expect(planGeneration([question, reply], { blockId: reply.id, reasoning: '' })).toMatchObject({ prefill: '', reasoning: '', thinking: false, newVersion: true })
      const onlyThoughts = thought('', 'Paris?')
      expect(planGeneration([question, onlyThoughts], { blockId: onlyThoughts.id, reasoning: '  ' })).toMatchObject({ reasoning: '', thinking: false, newVersion: true })
    })
  })
})

describe('message versions', () => {
  const reply = (content: string, more: Partial<MessageBlock> = {}): MessageBlock => ({ ...createBlock('assistant', content) as MessageBlock, ...more })

  it('keeps the text as it was and shows a new, last version', () => {
    const first = reply('First')
    expect(versionsOf(first)).toEqual(['First'])
    expect(withNewVersion(first, '')).toEqual({ content: '', versions: ['First'] })

    const second = reply('Second', { versions: ['First'] })
    expect(versionsOf(second)).toEqual(['First', 'Second'])
    expect([shownVersion(second), versionCount(second)]).toEqual([1, 2])
    // From an earlier one, the new version still goes last.
    const earlier = reply('First', { versions: ['Second'], version: 0 })
    expect(withNewVersion(earlier, 'Third')).toEqual({ content: 'Third', versions: ['First', 'Second'] })
  })

  it('switches between versions, keeping each one\'s text', () => {
    const block = reply('Third, edited', { versions: ['First', 'Second'] })
    const fields = withVersionShown(block, 0)
    expect(fields).toEqual({ content: 'First', versions: ['Second', 'Third, edited'], version: 0 })
    const back = withVersionShown({ ...block, ...fields }, 2)
    expect(back).toEqual({ content: 'Third, edited', versions: ['First', 'Second'] })
  })

  it('deletes the version shown, showing the one before it, or the next if it was the first', () => {
    expect(withoutVersion(reply('Third', { versions: ['First', 'Second'] }))).toEqual({ content: 'Second', versions: ['First'] })
    expect(withoutVersion(reply('First', { versions: ['Second', 'Third'], version: 0 }))).toEqual({ content: 'Second', versions: ['Third'], version: 0 })
    expect(withoutVersion(reply('Second', { versions: ['First'] }))).toEqual({ content: 'First' })
    expect(withoutVersion(reply('Only'))).toEqual({ content: 'Only' })
  })

  it('keeps at most VERSION_LIMIT versions, dropping the oldest', () => {
    const texts = Array.from({ length: VERSION_LIMIT - 1 }, (_, i) => `Reply ${i + 1}`)
    const full = reply(`Reply ${VERSION_LIMIT}`, { versions: texts })
    const fields = withNewVersion(full, 'Newest')
    expect(fields.versions).toHaveLength(VERSION_LIMIT - 1)
    expect(fields.versions![0]).toBe('Reply 2')
    expect(fields.content).toBe('Newest')
  })

  it('writes into a version whether it is shown or not, still showing the same one', () => {
    const block = reply('First', { versions: ['Second', 'Third'], version: 0 })
    expect(withVersionText(block, 2, 'Third, longer')).toEqual({ content: 'First', versions: ['Second', 'Third, longer'], version: 0 })
    expect(withVersionText(block, 0, 'First, longer')).toEqual({ content: 'First, longer', versions: ['Second', 'Third'], version: 0 })
    expect(withVersionText(block, 3, 'Nowhere')).toEqual({ content: 'First', versions: ['Second', 'Third'], version: 0 })
  })

  it('keeps each version\'s reasoning with it, and versions without any as their text', () => {
    const block = reply('Second', { reasoning: 'Second thoughts', versions: ['First'] })
    expect(versionsOf(block)).toEqual(['First', { content: 'Second', reasoning: 'Second thoughts' }])
    expect(withVersionShown(block, 0)).toEqual({ content: 'First', versions: [{ content: 'Second', reasoning: 'Second thoughts' }], version: 0 })
    const first = reply('First', withVersionShown(block, 0))
    expect(withVersionShown(first, 1)).toEqual({ content: 'Second', reasoning: 'Second thoughts', versions: ['First'] })

    expect(withNewVersion(block, 'Third', 'More thoughts')).toEqual({
      content: 'Third',
      reasoning: 'More thoughts',
      versions: ['First', { content: 'Second', reasoning: 'Second thoughts' }]
    })
    // A reply streams its reasoning into its own version too; without any given, the version keeps its own.
    expect(withVersionText(first, 1, 'Second, longer', 'Longer thoughts').versions).toEqual([{ content: 'Second, longer', reasoning: 'Longer thoughts' }])
    expect(withVersionText(first, 1, 'Second, longer').versions).toEqual([{ content: 'Second, longer', reasoning: 'Second thoughts' }])
    expect(withVersionText(first, 1, 'Second', '').versions).toEqual(['Second'])
  })

  it('takes back an empty new version, keeping the others as they are now', () => {
    const before = reply('First', { versions: ['Second'], version: 0 })
    // The new one is shown: the version shown before shows again.
    expect(withoutNewVersion(reply('', { versions: ['First', 'Second'] }), before)).toEqual({ content: 'First', versions: ['Second'], version: 0 })
    // Another one is shown, and was edited meanwhile: it stays shown, as it is.
    const now = reply('Second, edited', { versions: ['First', ''], version: 1 })
    expect(withoutNewVersion(now, before)).toEqual({ content: 'Second, edited', versions: ['First'] })
  })

  it('brings back the oldest version when taking back a new one that pushed it out', () => {
    const texts = Array.from({ length: VERSION_LIMIT }, (_, i) => `Reply ${i + 1}`)
    const before = reply(texts.at(-1)!, { versions: texts.slice(0, -1) })
    const full = { ...before, ...withNewVersion(before, '') }
    expect(versionCount(full)).toBe(VERSION_LIMIT)
    expect(versionsOf({ ...full, ...withoutNewVersion(full, before) })).toEqual(texts)
    // Showing the second oldest, it still shows that one.
    const earlier = { ...full, ...withVersionShown(full, 0) }
    const back = withoutNewVersion(earlier, before)
    expect(versionsOf(back)).toEqual(texts)
    expect(back.content).toBe('Reply 2')
  })

  it('reads a version index that is out of range as the nearest version', () => {
    expect(shownVersion(reply('Shown', { versions: ['Other'], version: 7 }))).toBe(1)
    expect(versionsOf(reply('Shown', { versions: ['Other'], version: 7 }))).toEqual(['Other', 'Shown'])
    expect(shownVersion(reply('Shown', { versions: [], version: 3 }))).toBe(0)
  })

  it('copies versions with the session and counts them as content', () => {
    const original = sessionWith([message('user', 'Hi'), reply('', { versions: ['An earlier reply'] })])
    expect(sessionHasContent(sessionWith([message('assistant', '')]))).toBe(false)
    expect(sessionHasContent(original)).toBe(true)

    const copy = duplicateSession(original, 'Copy')
    const copied = segmentOf(copy).blocks[1] as MessageBlock
    expect(copied.versions).toEqual(['An earlier reply'])
    copied.versions!.push('only in the copy')
    expect((segmentOf(original).blocks[1] as MessageBlock).versions).toEqual(['An earlier reply'])
  })

  it('copies reasoning with the session and counts it as content', () => {
    expect(sessionHasContent(sessionWith([message('user', ''), reply('', { reasoning: 'Thoughts to start from' })]))).toBe(true)
    expect(sessionHasContent(sessionWith([message('user', ''), reply('', { versions: [{ content: '', reasoning: 'Kept thoughts' }] })]))).toBe(true)

    const original = sessionWith([message('user', 'Hi'), reply('Hello', { reasoning: 'Be nice', versions: [{ content: 'Hey', reasoning: 'Be brief' }] })])
    const copied = segmentOf(duplicateSession(original, 'Copy')).blocks[1] as MessageBlock
    expect(copied).toMatchObject({ reasoning: 'Be nice', versions: [{ content: 'Hey', reasoning: 'Be brief' }] })
    expect(copied.versions![0]).not.toBe((segmentOf(original).blocks[1] as MessageBlock).versions![0])
  })
})

describe('sessions', () => {
  it('starts as Start → a conversation segment laid out like the classic editor → End', () => {
    const session = createDefaultSession('A', 'model')
    expect(session.flow.nodes.map(n => n.kind)).toEqual(['start', 'segment', 'end'])
    expect(session.flow.edges).toHaveLength(2)
    expect(segmentOf(session).blocks.map(b => b.kind === 'message' ? b.role : b.kind)).toEqual(['snippets', 'system', 'user', 'assistant'])
  })

  it('picks the next free title', () => {
    expect(nextSessionTitle([])).toBe('Session 1')
    expect(nextSessionTitle([{ title: 'Session 1' }, { title: 'Session 3' }])).toBe('Session 4')
    expect(nextSessionTitle([{ title: 'Session 2' }])).toBe('Session 3')
  })

  it('numbers titles after the open sessions, skipping archived titles', () => {
    expect(nextSessionTitle([{ title: 'Session 1', archivedAt: 1 }, { title: 'Research' }])).toBe('Session 2')
    expect(nextSessionTitle([{ title: 'Session 1', archivedAt: 1 }])).toBe('Session 2')
    expect(nextSessionTitle([{ title: 'Old', archivedAt: 1 }])).toBe('Session 1')
  })

  it('duplicates with fresh ids and independent data', () => {
    const original = createDefaultSession('A', 'model')
    const copy = duplicateSession(original, 'B')

    expect(copy).toMatchObject({ title: 'B', model: 'model' })
    expect(copy.id).not.toBe(original.id)
    copy.flow.nodes.forEach((node, i) => expect(node.id).not.toBe(original.flow.nodes[i]!.id))
    segmentOf(copy).blocks.forEach((block, i) => expect(block.id).not.toBe(segmentOf(original).blocks[i]!.id))

    const snippets = segmentOf(copy).blocks.find(b => b.kind === 'snippets')!
    snippets.items.push(createSnippet('only in the copy'))
    expect(segmentOf(original).blocks.find(b => b.kind === 'snippets')!.items).toEqual([])
  })

  it('knows whether closing a session loses work', () => {
    expect(sessionHasContent(createDefaultSession())).toBe(false)
    expect(sessionHasContent(sessionWith([message('system', 'rules')]))).toBe(true)
    expect(sessionHasContent(sessionWith([{ ...createBlock('snippets'), items: [createSnippet('x')] } as Block]))).toBe(true)
    const withNote = createDefaultSession()
    withNote.flow.nodes.push(createNode('note', { key: 'note' }))
    expect(sessionHasContent(withNote)).toBe(true)
    expect(FLOW_TEMPLATES.filter(t => t.id !== 'conversation').every(t => sessionHasContent(createSession({ flow: t.create() })))).toBe(true)
  })
})
