import { describe, expect, it, vi } from 'vitest'
import { createBlock, type ChatMessage, type GenerateStats } from '~/lib/blocks'
import { normalizeMessages, runFlow, type CachedReply, type GenerateCall, type PreparedSegment, type RunDeps, type RunEvent } from '~/lib/flow/engine'
import { FLOW_TEMPLATES } from '~/lib/flow/templates'
import { createEdge, createFlowSettings, createNode, type Flow, type FlowNode } from '~/lib/flow/types'

type Reply = string | ((call: GenerateCall) => string)

/** A model that answers from a script, in order, recording what it was sent. */
function scriptedModel(...replies: Reply[]) {
  const calls: GenerateCall[] = []
  const generate = vi.fn(async (call: GenerateCall) => {
    calls.push({ ...call, messages: structuredClone(call.messages) })
    const next = replies.shift() ?? 'ok'
    const text = typeof next === 'function' ? next(call) : next
    for (const word of text.split(/(?<= )/)) call.onText(word)
    return { stopReason: 'eosFound' }
  })
  return { calls, generate }
}

function flowOf(nodes: FlowNode[], links: [FlowNode, string, FlowNode][], settings = createFlowSettings()): Flow {
  return { settings, nodes, edges: links.map(([a, handle, b]) => createEdge(a.id, handle, b.id)) }
}

const start = (input = '') => createNode('start', { key: 'start', input })
const end = (output = '{{last}}') => createNode('end', { key: 'end', output })
const segment = (key: string, user: string, init: Partial<Extract<FlowNode, { kind: 'segment' }>> = {}) =>
  createNode('segment', { key, blocks: [createBlock('user', user)], ...init })

function run(flow: Flow, deps: Partial<RunDeps> & Pick<RunDeps, 'generate'>, input = 'hi', signal = new AbortController().signal) {
  return runFlow({ flow, model: 'default-model', input, signal }, deps)
}

const roles = (messages: ChatMessage[]) => messages.map(m => `${m.role}: ${m.content}`)

describe('runFlow', () => {
  it('walks Start → segments → End, building up the conversation', async () => {
    const s = start()
    const a = segment('greet', 'Say hello to {{input}}')
    const b = segment('follow', 'Now say goodbye')
    const e = end()
    const model = scriptedModel('Hello Ada', 'Goodbye Ada')

    const result = await run(flowOf([s, a, b, e], [[s, 'out', a], [a, 'out', b], [b, 'out', e]]), model, 'Ada')

    expect(result.status).toBe('done')
    expect(result.output).toBe('Goodbye Ada')
    expect(roles(model.calls[1]!.messages)).toEqual([
      'user: Say hello to Ada',
      'assistant: Hello Ada',
      'user: Now say goodbye'
    ])
    expect(result.transcript.map(m => m.content)).toEqual(['Say hello to Ada', 'Hello Ada', 'Now say goodbye', 'Goodbye Ada'])
    expect(result.steps.map(step => [step.kind, step.status])).toEqual([['start', 'done'], ['segment', 'done'], ['segment', 'done'], ['end', 'done']])
    expect(result.nodes.greet).toMatchObject({ output: 'Hello Ada', visits: 1 })
  })

  it('keeps setup-only segments out of the conversation but makes their output available', async () => {
    const s = start()
    const plan = segment('plan', 'Plan an answer to {{input}}', { ephemeral: true })
    const answer = segment('answer', 'Answer {{input}} following this plan: {{nodes.plan.output}}')
    const model = scriptedModel('1. be brief', 'Brief answer')

    const result = await run(flowOf([s, plan, answer], [[s, 'out', plan], [plan, 'out', answer]]), model, 'why?')

    expect(roles(model.calls[1]!.messages)).toEqual(['user: Answer why? following this plan: 1. be brief'])
    expect(result.transcript.map(m => m.content)).toEqual(['Answer why? following this plan: 1. be brief', 'Brief answer'])
  })

  it('merges system prompts from the flow, groups and segment, and lets each level choose the model', async () => {
    const s = start()
    const outer = createNode('group', { key: 'outer', system: 'Outer rules.', model: 'big-model', temperature: 0.2 })
    const inner = createNode('group', { key: 'inner', parentId: outer.id, system: 'Inner rules.' })
    const a = segment('a', 'Hi', { parentId: inner.id })
    a.blocks.unshift(createBlock('system', 'Segment rules.'))
    const b = segment('b', 'Hi again', { model: 'small-model' })
    const model = scriptedModel('one', 'two')
    const settings = createFlowSettings({ system: 'Flow rules.' })

    await run(flowOf([s, outer, inner, a, b], [[s, 'out', a], [a, 'out', b]], settings), model)

    expect(model.calls[0]).toMatchObject({ model: 'big-model', temperature: 0.2 })
    expect(model.calls[0]!.messages[0]).toEqual({ role: 'system', content: 'Flow rules.\n\nOuter rules.\n\nInner rules.\n\nSegment rules.' })
    expect(model.calls[1]).toMatchObject({ model: 'small-model' })
    expect(model.calls[1]!.temperature).toBeUndefined()
    expect(model.calls[1]!.messages[0]).toEqual({ role: 'system', content: 'Flow rules.' })
  })

  it('limits what a segment sees with isolated and window context', async () => {
    const s = start()
    const segments = ['one', 'two', 'three'].map(key => segment(key, key))
    const isolated = segment('isolated', 'alone', { context: 'isolated' })
    const windowed = segment('windowed', 'recent', { context: 'window', window: 2 })
    const chain = [s, ...segments, isolated, windowed]
    const model = scriptedModel()

    await run(flowOf(chain, chain.slice(0, -1).map((node, i) => [node, 'out', chain[i + 1]!])), model)

    expect(roles(model.calls[3]!.messages)).toEqual(['user: alone'])
    expect(roles(model.calls[4]!.messages)).toEqual(['user: alone', 'assistant: ok', 'user: recent'])
  })

  it('validates structured output and asks again with the problems', async () => {
    const s = start()
    const schema = JSON.stringify({ type: 'object', properties: { score: { type: 'integer' } }, required: ['score'] })
    const rate = segment('rate', 'Rate it', { schema, saveAs: 'rating' })
    const model = scriptedModel('{"score": "high"}', 'Sure: ```json\n{"score": 9}\n```')

    const result = await run(flowOf([s, rate], [[s, 'out', rate]]), model)

    expect(result.status).toBe('done')
    expect(result.vars.rating).toEqual({ score: 9 })
    expect(model.calls[0]!.jsonSchema).toEqual(JSON.parse(schema))
    expect(model.calls[0]!.messages[0]!.content).toMatch(/JSON Schema/)
    expect(model.calls[1]!.messages.at(-1)!.content).toMatch(/\$\.score: expected integer, got string/)
    expect(result.steps[1]).toMatchObject({ attempts: 2, output: { score: 9 } })
  })

  it('fails when retries run out, unless the segment has an error path', async () => {
    const s = start()
    const schema = '{"type":"object","required":["x"]}'
    const strict = segment('strict', 'Go', { schema, retries: 1 })
    const model = () => scriptedModel('nope', 'still nope')

    const failed = await run(flowOf([s, strict], [[s, 'out', strict]]), model())
    expect(failed.status).toBe('error')
    expect(failed.error).toMatch(/doesn't match its schema/)
    expect(failed.steps.at(-1)!.status).toBe('error')

    const fallback = segment('fallback', 'Explain: {{error}}', { context: 'isolated' })
    const recovered = await run(flowOf([s, strict, fallback], [[s, 'out', strict], [strict, 'error', fallback]]), model())
    expect(recovered.status).toBe('done')
    expect(recovered.nodes.strict!.error).toMatch(/schema/)
    expect(recovered.steps.map(step => step.status)).toEqual(['done', 'error', 'done'])
  })

  it('branches on conditions and loops like a state machine', async () => {
    const s = start()
    const init = createNode('set', { key: 'init', assignments: [{ id: 'a', name: 'tries', expression: '0' }] })
    const attempt = segment('attempt', 'Try #{{vars.tries}}', { context: 'isolated', saveAs: 'reply' })
    const bump = createNode('set', { key: 'bump', assignments: [{ id: 'b', name: 'tries', expression: 'vars.tries + 1' }] })
    const check = createNode('condition', { key: 'check', branches: [{ id: 'good', label: 'Good', expression: 'contains(vars.reply, "yes") or vars.tries >= 5' }] })
    const e = end('{{vars.tries}}')
    const model = scriptedModel('no', 'no', 'yes!')

    const result = await run(flowOf([s, init, attempt, bump, check, e], [
      [s, 'out', init], [init, 'out', attempt], [attempt, 'out', bump], [bump, 'out', check],
      [check, 'good', e], [check, 'else', attempt]
    ]), model)

    expect(result.output).toBe(3)
    expect(model.calls.map(c => c.messages.at(-1)!.content)).toEqual(['Try #0', 'Try #1', 'Try #2'])
    expect(result.nodes.attempt!.visits).toBe(3)
    expect(result.steps.filter(step => step.kind === 'condition').map(step => step.handle)).toEqual(['else', 'else', 'good'])
  })

  it('runs loop nodes: counted, for each item, and while a condition holds', async () => {
    const build = (loop: FlowNode) => {
      const s = start()
      const body = createNode('set', { key: 'body', assignments: [{ id: 'x', name: 'seen', expression: 'append(vars.seen, loop.item ?? loop.index)' }] })
      const e = end('{{vars.seen}}')
      return flowOf([s, loop, body, e], [[s, 'out', loop], [loop, 'body', body], [body, 'out', loop], [loop, 'done', e]])
    }
    const model = scriptedModel()
    const counted = await run(build(createNode('loop', { key: 'loop', mode: 'count', count: 3 })), model)
    expect(counted.output).toEqual([0, 1, 2])

    const each = await run(build(createNode('loop', { key: 'loop', mode: 'forEach', items: 'split(input, ",")' })), model, 'a, b')
    expect(each.output).toEqual(['a', 'b'])

    const whileLoop = await run(build(createNode('loop', { key: 'loop', mode: 'while', condition: 'len(vars.seen) < 4', max: 10 })), model)
    expect(whileLoop.output).toEqual([0, 1, 2, 3])

    const capped = await run(build(createNode('loop', { key: 'loop', mode: 'while', condition: 'true', max: 2 })), model)
    expect(capped.output).toEqual([0, 1])
    expect(capped.steps.at(-2)!.detail).toMatch(/limit of 2/)
    expect(model.generate).not.toHaveBeenCalled()
  })

  it('stops endless cycles at the step limit', async () => {
    const s = start()
    const a = createNode('set', { key: 'a', assignments: [] })
    const b = createNode('set', { key: 'b', assignments: [] })
    const flow = flowOf([s, a, b], [[s, 'out', a], [a, 'out', b], [b, 'out', a]], createFlowSettings({ maxSteps: 25 }))

    const result = await run(flow, scriptedModel())

    expect(result.status).toBe('error')
    expect(result.error).toMatch(/Stopped after 25 steps/)
    expect(result.steps).toHaveLength(25)
  })

  it('injects memories and retrieved knowledge from groups and context edges', async () => {
    const s = start()
    const group = createNode('group', { key: 'team' })
    const notes = createNode('memory', { key: 'profile', title: 'Profile', parentId: group.id, content: 'Name: {{vars.name}}' })
    const docs = createNode('knowledge', {
      key: 'docs',
      title: 'Docs',
      placement: 'message',
      instructions: 'Use these:',
      documents: [
        { id: 'd1', name: 'Passwords', text: 'Reset your password from Settings.' },
        { id: 'd2', name: 'Billing', text: 'Invoices arrive monthly.' }
      ]
    })
    const set = createNode('set', { key: 'set', assignments: [{ id: 'n', name: 'name', expression: '"Ada"' }] })
    const ask = segment('ask', '{{input}}', { parentId: group.id })
    const outside = segment('outside', 'Again')
    const model = scriptedModel()
    const flow = flowOf([s, group, notes, docs, set, ask, outside], [[s, 'out', set], [set, 'out', ask], [ask, 'out', outside], [docs, 'ctx', ask]])

    const result = await run(flow, model, 'How do I reset my password?')

    expect(roles(model.calls[0]!.messages)).toEqual([
      'system: ## Profile\nName: Ada',
      'user: Use these:\n\n[1] Passwords\nReset your password from Settings.\n\nHow do I reset my password?'
    ])
    expect(result.steps.find(step => step.nodeId === ask.id)!.hits!.map(hit => hit.source)).toEqual(['Docs › Passwords'])
    // Neither the group's memory nor the retrieved passages reach segments outside, or the conversation.
    expect(model.calls[1]!.messages[0]!.role).toBe('user')
    expect(result.transcript[0]!.content).toBe('How do I reset my password?')
  })

  it('embeds once per text for semantic search', async () => {
    const s = start()
    const docs = createNode('knowledge', {
      key: 'docs',
      search: 'semantic',
      embeddingModel: 'embedder',
      documents: [{ id: 'd', name: 'D', text: 'alpha' }, { id: 'e', name: 'E', text: 'beta' }]
    })
    const a = segment('a', 'q1')
    const b = segment('b', 'q2')
    const embed = vi.fn(async (_model: string, texts: string[]) => texts.map(text => text === 'beta' ? [0, 1] : [1, 0]))
    const flow = flowOf([s, docs, a, b], [[s, 'out', a], [a, 'out', b], [docs, 'ctx', a], [docs, 'ctx', b]])

    const result = await run(flow, { ...scriptedModel(), embed }, 'q')

    expect(embed).toHaveBeenCalledTimes(1)
    expect(embed).toHaveBeenCalledWith('embedder', ['q', 'alpha', 'beta'], expect.anything())
    expect(result.status).toBe('done')
  })

  it('searches knowledge for the segment’s own question when the query comes out empty', async () => {
    const s = start()
    const docs = createNode('knowledge', {
      key: 'docs',
      title: 'Docs',
      instructions: '',
      chunkSize: 50,
      chunkOverlap: 0,
      topK: 1,
      documents: [{ id: 'd', name: 'Parts', text: 'Sprockets drive the chain on every bike we sell.\n\nPulleys lift heavy loads with ropes in the shop.' }]
    })
    const ask = segment('ask', 'How do pulleys help?')
    const model = scriptedModel()

    // No run input, so {{input}}, the default query, is empty.
    const result = await run(flowOf([s, docs, ask], [[s, 'out', ask], [docs, 'ctx', ask]]), model, '')

    expect(model.calls[0]!.messages[0]!.content).toBe('[1] Parts (part 2)\nPulleys lift heavy loads with ropes in the shop.')
    expect(result.steps.at(-1)!.hits!.map(hit => hit.text)).toEqual(['Pulleys lift heavy loads with ropes in the shop.'])
  })

  it('writes outputs to store memories and returns them to keep', async () => {
    const s = start()
    const facts = createNode('memory', { key: 'facts', title: 'Facts', memory: 'store', entries: ['Likes tea'], limit: 5 })
    const note = segment('note', 'Remember', { memoryWrites: [facts.id], ephemeral: true })
    const use = segment('use', 'What do you know?')
    const scratch = createNode('memory', { key: 'scratch', memory: 'store', persist: false })
    note.memoryWrites.push(scratch.id)
    const model = scriptedModel('Lives in Leeds', 'ok')
    const flow = flowOf([s, facts, scratch, note, use], [[s, 'out', note], [note, 'out', use], [facts, 'ctx', use]])

    const result = await run(flow, model)

    expect(model.calls[1]!.messages[0]!.content).toBe('## Facts\n- Likes tea\n- Lives in Leeds')
    expect(result.memory).toEqual({ [facts.id]: ['Likes tea', 'Lives in Leeds'] })
    // The step records exactly what was recalled, and where it went.
    expect(result.steps.find(step => step.nodeId === use.id)!.recalled).toEqual([
      { nodeId: facts.id, kind: 'memory', title: 'Facts', placement: 'system', text: '## Facts\n- Likes tea\n- Lives in Leeds' }
    ])
  })

  it('writes structured output to memory as readable lines, not JSON', async () => {
    const s = start()
    const facts = createNode('memory', { key: 'facts', title: 'Facts', memory: 'store' })
    const schema = JSON.stringify({ type: 'object', properties: { mood: { type: 'string' }, topics: { type: 'array', items: { type: 'string' } } } })
    const note = segment('note', 'Remember', { memoryWrites: [facts.id], schema })
    const model = scriptedModel('{"mood":"calm","topics":["tea","rain"]}')

    const result = await run(flowOf([s, facts, note], [[s, 'out', note]]), model)

    expect(result.memory).toEqual({ [facts.id]: ['Mood: calm\nTopics: tea, rain'] })
  })

  it('drops a full store’s oldest entries, with a warning on the step', async () => {
    const s = start()
    const full = Array.from({ length: 1000 }, (_, i) => `Fact ${i}`)
    const facts = createNode('memory', { key: 'facts', title: 'Facts', memory: 'store', entries: full })
    const note = createNode('remember', { key: 'note', memoryId: facts.id, text: 'New fact' })

    const result = await run(flowOf([s, facts, note], [[s, 'out', note]]), scriptedModel())

    expect(result.memory[facts.id]).toHaveLength(1000)
    expect(result.memory[facts.id]!.at(-1)).toBe('New fact')
    expect(result.steps.at(-1)!.warnings).toEqual(['“Facts” is full (1000 entries), so its oldest entry was dropped.'])
  })

  it('reads a store memory as a step: the latest entries, or the most relevant', async () => {
    const s = start()
    const facts = createNode('memory', { key: 'facts', memory: 'store', entries: ['Ada likes tea', 'Ada lives in Leeds', 'Bob likes coffee', 'It rained'] })
    const latest = createNode('recall', { key: 'latest', memoryId: facts.id, mode: 'recent', limit: 2 })
    const relevant = createNode('recall', { key: 'relevant', memoryId: facts.id, mode: 'keyword', query: 'What does {{input}} like?', limit: 2, saveAs: 'found' })
    const e = end('{{join(vars.found, "; ")}}')
    const flow = flowOf([s, facts, latest, relevant, e], [[s, 'out', latest], [latest, 'out', relevant], [relevant, 'out', e]])

    const result = await run(flow, scriptedModel(), 'Ada')

    expect(result.nodes.latest!.output).toEqual(['Bob likes coffee', 'It rained'])
    expect(result.output).toBe('Ada likes tea; Bob likes coffee')
  })

  it('recalls by meaning with an embedding model', async () => {
    const s = start()
    const facts = createNode('memory', { key: 'facts', memory: 'store', entries: ['cats', 'dogs'] })
    const recall = createNode('recall', { key: 'recall', memoryId: facts.id, mode: 'semantic', query: 'kitten', limit: 1, embeddingModel: 'embed' })
    const embed = vi.fn(async (_model: string, texts: string[]) => texts.map(text => text === 'dogs' ? [0, 1] : [1, 0]))

    const result = await run(flowOf([s, facts, recall], [[s, 'out', recall]]), { ...scriptedModel(), embed })

    expect(result.nodes.recall!.output).toEqual(['cats'])
  })

  it('adds, replaces and forgets store entries as steps, and keeps them', async () => {
    const s = start()
    const facts = createNode('memory', { key: 'facts', memory: 'store', entries: ['old fact', 'Ada likes tea'], persist: true })
    const add = createNode('remember', { key: 'add', memoryId: facts.id, text: '{{input}} is here' })
    const forget = createNode('remember', { key: 'forget', memoryId: facts.id, mode: 'forget', text: 'OLD' })
    const flow = flowOf([s, facts, add, forget], [[s, 'out', add], [add, 'out', forget]])

    const result = await run(flow, scriptedModel(), 'Ada')
    expect(result.memory[facts.id]).toEqual(['Ada likes tea', 'Ada is here'])
    expect(result.nodes.forget!.output).toBe(1)

    const replace = createNode('remember', { key: 'replace', memoryId: facts.id, mode: 'replace', text: 'only this' })
    const again = await run(flowOf([s, facts, replace], [[s, 'out', replace]]), scriptedModel())
    expect(again.memory[facts.id]).toEqual(['only this'])
  })

  it('asks the user, and stops when they decline', async () => {
    const s = start()
    const question = createNode('ask', { key: 'q', prompt: 'Your name? (input was {{input}})', saveAs: 'name' })
    const reply = segment('reply', 'Greet them')
    const flow = flowOf([s, question, reply], [[s, 'out', question], [question, 'out', reply]])
    const ask = vi.fn(async () => 'Grace')
    const model = scriptedModel()

    const result = await run(flow, { ...model, ask })
    expect(ask).toHaveBeenCalledWith({ nodeId: question.id, title: 'Ask user', prompt: 'Your name? (input was hi)', signal: expect.any(AbortSignal) })
    expect(result.vars.name).toBe('Grace')
    expect(roles(model.calls[0]!.messages)).toEqual(['user: Grace\n\nGreet them'])

    const declined = await run(flow, { ...model, ask: async () => null })
    expect(declined.status).toBe('stopped')
  })

  it('stops when aborted, marking the running step', async () => {
    const controller = new AbortController()
    const s = start()
    const a = segment('a', 'Go')
    const generate = vi.fn(async (call: GenerateCall) => {
      call.onText('partial')
      controller.abort()
      throw new DOMException('Aborted', 'AbortError')
    })

    const result = await run(flowOf([s, a], [[s, 'out', a]]), { generate }, 'x', controller.signal)

    expect(result.status).toBe('stopped')
    expect(result.steps.at(-1)!.status).toBe('stopped')
  })

  it('reports progress as events', async () => {
    const events: RunEvent[] = []
    const s = start()
    const a = segment('a', 'Go')
    await run(flowOf([s, a], [[s, 'out', a]]), { ...scriptedModel('one two'), onEvent: event => events.push(event) })

    expect(events.filter(e => e.type === 'step')).toHaveLength(2)
    expect(events.filter(e => e.type === 'delta').map(e => e.type === 'delta' && e.text).join('')).toBe('one two')
    expect(events.at(-1)).toMatchObject({ type: 'state', state: { transcript: [{ content: 'Go' }, { content: 'one two' }] } })
  })

  it('needs exactly one Start node', async () => {
    const result = await run(flowOf([segment('a', 'x')], []), scriptedModel())
    expect(result).toMatchObject({ status: 'error', error: expect.stringMatching(/Start node/) })
  })

  it('runs every template without errors', async () => {
    for (const template of FLOW_TEMPLATES) {
      const model = scriptedModel(...Array.from({ length: 30 }, () => (call: GenerateCall) => {
        if (!call.jsonSchema) return 'A reply.'
        const schema = call.jsonSchema as { properties: Record<string, unknown> }
        if ('category' in schema.properties) return '{"category":"question"}'
        if ('plain' in schema.properties) return '{"plain":{"reason":"Clear","score":8},"playful":{"reason":"Fun","score":6},"bold":{"reason":"Loud","score":5}}'
        if ('score' in schema.properties) return '{"score":9,"feedback":"Good"}'
        if ('query' in schema.properties) return '{"query":"password reset email"}'
        return '{"people":[{"name":"Priya"}]}'
      }))
      let answers = 0
      const result = await run(template.create(), { ...model, ask: async () => answers++ ? 'bye' : 'My name is Ada' })
      expect([template.id, result.status, result.error]).toEqual([template.id, 'done', undefined])
    }
  })
})

/** A model whose replies are released by hand, to control which branch finishes first. */
function heldModel() {
  const held: { call: GenerateCall, reply: (text: string) => void }[] = []
  const generate = vi.fn((call: GenerateCall) => new Promise<GenerateStats>((resolve, reject) => {
    call.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    held.push({
      call,
      reply: (text) => {
        call.onText(text)
        resolve({ stopReason: 'eosFound' })
      }
    })
  }))
  /** The held call whose last message mentions `text`. */
  const find = (text: string) => held.find(h => h.call.messages.at(-1)!.content.includes(text))!
  return { generate, held, find }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0))

const set = (key: string, name: string, expression: string) =>
  createNode('set', { key, assignments: [{ id: key, name, expression }] })

describe('runFlow: paths at the same time', () => {
  it('runs every edge of an output at once, and waits for all of them where they meet', async () => {
    const s = start()
    const a = segment('critic_a', 'Review as A', { title: 'Critic A', ephemeral: true })
    const b = segment('critic_b', 'Review as B', { title: 'Critic B', ephemeral: true })
    const weigh = segment('weigh', 'Pick the better review')
    const flow = flowOf([s, a, b, weigh], [[s, 'out', a], [s, 'out', b], [a, 'out', weigh], [b, 'out', weigh]])
    const model = heldModel()

    const running = run(flow, model)
    await settle()
    expect(model.held).toHaveLength(2)
    // B finishes first, but A comes first: it is first on the canvas.
    model.find('as B').reply('B is fine')
    await settle()
    expect(model.held).toHaveLength(2)
    model.find('as A').reply('A has notes')
    await settle()
    const last = model.held.at(-1)!
    expect(roles(last.call.messages)).toEqual([
      'user: The paths that led here produced:\n\n### 1. Critic A\nA has notes\n\n### 2. Critic B\nB is fine\n\nPick the better review'
    ])
    last.reply('A wins')
    const result = await running

    expect(result.status).toBe('done')
    expect(result.nodes.weigh).toMatchObject({ output: 'A wins', inputs: ['A has notes', 'B is fine'] })
    expect(result.steps.map(step => [step.title, step.branch])).toEqual([
      ['Start', undefined],
      ['Critic A', 'Critic A'],
      ['Critic B', 'Critic B'],
      ['Segment', undefined]
    ])
    expect(result.steps.at(-1)!.via).toHaveLength(2)
  })

  it('handles any number of paths, and lets a template read them as inputs', async () => {
    const s = start()
    const views = ['one', 'two', 'three', 'four'].map(key => segment(key, `View ${key}`, { ephemeral: true }))
    const e = end('{{join(inputs, "|")}}')
    const flow = flowOf([s, ...views, e], [...views.map(v => [s, 'out', v] as [FlowNode, string, FlowNode]), ...views.map(v => [v, 'out', e] as [FlowNode, string, FlowNode])])
    const reply = (call: GenerateCall) => call.messages.at(-1)!.content.replace('View ', '')
    const model = scriptedModel(reply, reply, reply, reply)

    const result = await run(flow, model)

    expect(result.output).toBe('one|two|three|four')
    expect(model.calls).toHaveLength(4)
  })

  it('gives each path its own copy of the run, merged in a fixed order whichever finishes first', async () => {
    const s = start()
    const a1 = segment('a1', 'First in A')
    const a2 = segment('a2', 'Second in A')
    const setA = set('set_a', 'winner', '"a"')
    const b1 = segment('b1', 'Only in B')
    const setB = set('set_b', 'winner', '"b"')
    const e = end('{{vars.winner}}')
    e.merge.keepMessages = true
    const flow = flowOf([s, a1, a2, setA, b1, setB, e], [
      [s, 'out', a1],
      [a1, 'out', a2],
      [a2, 'out', setA],
      [setA, 'out', e],
      [s, 'out', b1],
      [b1, 'out', setB],
      [setB, 'out', e]
    ])
    const model = heldModel()

    const running = run(flow, model)
    await settle()
    model.find('First in A').reply('a1 done')
    await settle()
    // A's second segment sees A's conversation, never B's.
    expect(roles(model.find('Second in A').call.messages)).toEqual(['user: First in A', 'assistant: a1 done', 'user: Second in A'])
    model.find('Second in A').reply('a2 done')
    await settle()
    model.find('Only in B').reply('b1 done')
    const result = await running

    // B comes after A, so its variable wins.
    expect(result.output).toBe('b')
    expect(result.transcript.map(m => m.content)).toEqual(['First in A', 'a1 done', 'Second in A', 'a2 done', 'Only in B', 'b1 done'])
    expect(result.nodes.a2).toMatchObject({ output: 'a2 done', visits: 1 })
  })

  it('keeps a variable only one path changed, whatever the order', async () => {
    const s = start()
    const init = set('init', 'x', '1')
    const changes = set('changes', 'x', '2')
    const reads = set('reads', 'y', 'vars.x')
    const e = end('{{vars.x}}/{{vars.y}}')
    // The path that doesn't change x comes last, but must not undo the change.
    const flow = flowOf([s, init, changes, reads, e], [[s, 'out', init], [init, 'out', changes], [init, 'out', reads], [changes, 'out', e], [reads, 'out', e]])

    const result = await run(flow, scriptedModel())

    expect(result.output).toBe('2/1')
  })

  it('drops the paths’ messages where they meet unless asked to keep them', async () => {
    const s = start()
    const a = segment('a', 'Path A')
    const b = segment('b', 'Path B')
    const after = segment('after', 'After', { showInputs: false })
    const model = scriptedModel('from a', 'from b', 'done')

    await run(flowOf([s, a, b, after], [[s, 'out', a], [s, 'out', b], [a, 'out', after], [b, 'out', after]]), model)

    expect(roles(model.calls[2]!.messages)).toEqual(['user: After'])
  })

  it('scores the paths that meet, so a condition can take the best', async () => {
    const s = start()
    const short = segment('short', 'Write it short')
    const long = segment('long', 'Write it long')
    const judge = segment('judge', 'Score them on clarity.', { score: { enabled: true, min: 1, max: 10 } })
    const check = createNode('condition', { key: 'check', branches: [{ id: 'good', label: 'Good', expression: 'nodes.judge.output.bestScore >= 7' }] })
    const good = end('{{nodes.judge.output.best}}: {{nodes.judge.output.bestOutput}}')
    const poor = createNode('end', { key: 'poor', output: 'none good enough' })
    const flow = flowOf([s, short, long, judge, check, good, poor], [
      [s, 'out', short], [s, 'out', long], [short, 'out', judge], [long, 'out', judge],
      [judge, 'out', check], [check, 'good', good], [check, 'else', poor]
    ])
    const model = scriptedModel('Brief.', 'A longer, clearer version.', '{"short":{"reason":"Too terse","score":4},"long":{"reason":"Clear","score":8}}')

    const result = await run(flow, model)

    const call = model.calls[2]!
    expect(Object.keys((call.jsonSchema as { properties: object }).properties)).toEqual(['short', 'long'])
    const asked = call.messages.at(-1)!.content
    expect(asked).toMatch(/^Score each of these from 1 \(worst\) to 10 \(best\)/)
    expect(asked).toContain('### short (Segment)\nBrief.')
    expect(asked).toContain('### long (Segment)\nA longer, clearer version.')
    expect(asked).toMatch(/Score them on clarity\.$/)
    expect(result.nodes.judge!.output).toEqual({
      scores: { short: 4, long: 8 },
      reasons: { short: 'Too terse', long: 'Clear' },
      ranking: ['long', 'short'],
      best: 'long',
      bestScore: 8,
      bestOutput: 'A longer, clearer version.'
    })
    expect(result.output).toBe('long: A longer, clearer version.')
  })

  it('lets a condition compare the paths that meet at it, by name', async () => {
    const s = start()
    const schema = JSON.stringify({ type: 'object', properties: { score: { type: 'integer' } }, required: ['score'] })
    const fan = segment('fan', 'Rate it as a fan', { schema })
    const critic = segment('critic', 'Rate it as a critic', { schema })
    const pick = createNode('condition', {
      key: 'pick',
      branches: [
        { id: 'fan', label: 'Fan wins', expression: 'best(paths, "score") == "fan"' },
        { id: 'close', label: 'Close', expression: 'abs(paths.fan.score - paths.critic.score) <= 1' }
      ]
    })
    // `paths` is what arrived at a step: further on, the paths' outputs are read by node.
    const fanWins = end('fan: {{nodes.fan.output.score}} vs {{nodes.critic.output.score}}{{paths.fan}}')
    const other = createNode('end', { key: 'other', output: 'other' })
    const flow = flowOf([s, fan, critic, pick, fanWins, other], [
      [s, 'out', fan], [s, 'out', critic], [fan, 'out', pick], [critic, 'out', pick],
      [pick, 'fan', fanWins], [pick, 'close', other], [pick, 'else', other]
    ])

    const result = await run(flow, scriptedModel('{"score":8}', '{"score":5}'))

    expect(result.steps.find(step => step.kind === 'condition')!.detail).toBe('Took “Fan wins”')
    expect(result.output).toBe('fan: 8 vs 5')
  })

  it('asks again when a score is out of range or a path is missing', async () => {
    const s = start()
    const a = segment('a', 'A')
    const b = segment('b', 'B')
    const judge = segment('judge', 'Score them.', { score: { enabled: true, min: 0, max: 5 } })
    const flow = flowOf([s, a, b, judge], [[s, 'out', a], [s, 'out', b], [a, 'out', judge], [b, 'out', judge]])
    const model = scriptedModel('one', 'two', '{"a":{"reason":"x","score":9}}', '{"a":{"reason":"x","score":2},"b":{"reason":"y","score":5}}')

    const result = await run(flow, model)

    expect(model.calls).toHaveLength(4)
    expect(model.calls[3]!.messages.at(-1)!.content).toMatch(/does not match the required JSON Schema/)
    expect(result.nodes.judge!.output).toMatchObject({ best: 'b', bestScore: 5, ranking: ['b', 'a'] })
  })

  it('doesn’t wait for a path that went another way', async () => {
    const s = start()
    const check = createNode('condition', { key: 'check', branches: [{ id: 'yes', label: 'Yes', expression: 'true' }] })
    const a = set('a', 'via', '"a"')
    const b = set('b', 'via', '"b"')
    const meet = set('meet', 'met', 'true')
    const e = end('{{vars.via}}')
    const flow = flowOf([s, check, a, b, meet, e], [[s, 'out', check], [check, 'yes', a], [check, 'else', b], [a, 'out', meet], [b, 'out', meet], [meet, 'out', e]])

    const result = await run(flow, scriptedModel())

    expect(result.status).toBe('done')
    expect(result.output).toBe('a')
    expect(result.nodes.meet!.visits).toBe(1)
  })

  it('doesn’t wait for a path that ended somewhere else', async () => {
    const s = start()
    const long = segment('long', 'Long way')
    const short = set('short', 'x', '1')
    const nowhere = set('nowhere', 'y', '2')
    const meet = set('meet', 'z', '3')
    const flow = flowOf([s, long, short, nowhere, meet], [[s, 'out', long], [s, 'out', short], [s, 'out', nowhere], [long, 'out', meet], [short, 'out', meet]])

    const result = await run(flow, scriptedModel('done'))

    expect(result.status).toBe('done')
    expect(result.nodes.meet).toMatchObject({ visits: 1, inputs: ['done', { x: 1 }] })
  })

  it('can take the first path to arrive and stop the others', async () => {
    const s = start()
    const fast = segment('fast', 'Fast')
    const slow = segment('slow', 'Slow')
    const e = end()
    e.merge.wait = 'first'
    const flow = flowOf([s, fast, slow, e], [[s, 'out', slow], [s, 'out', fast], [slow, 'out', e], [fast, 'out', e]])
    const model = heldModel()

    const running = run(flow, model)
    await settle()
    model.find('Fast').reply('quick')
    const result = await running

    expect(result.output).toBe('quick')
    expect(result.steps.find(step => step.title === 'Segment' && step.status === 'stopped')).toBeDefined()
  })

  it('limits how many replies are generated at once', async () => {
    const s = start()
    const views = ['a', 'b', 'c'].map(key => segment(key, `View ${key}`))
    const flow = flowOf([s, ...views], views.map(v => [s, 'out', v]), createFlowSettings({ concurrency: 2 }))
    const model = heldModel()

    const running = run(flow, model)
    await settle()
    expect(model.held).toHaveLength(2)
    model.held[0]!.reply('one')
    await settle()
    expect(model.held).toHaveLength(3)
    model.held[1]!.reply('two')
    model.held[2]!.reply('three')
    expect((await running).status).toBe('done')
  })

  it('runs a loop’s iterations at the same time, with their results in item order', async () => {
    const s = start()
    const each = createNode('loop', { key: 'each', mode: 'forEach', items: '["x", "y", "z"]', parallel: true })
    const work = segment('work', 'Work on {{loop.item}} ({{loop.iteration}} of {{loop.total}})', { ephemeral: true })
    const e = end('{{nodes.each.output}}')
    const flow = flowOf([s, each, work, e], [[s, 'out', each], [each, 'body', work], [work, 'out', each], [each, 'done', e]])
    const model = heldModel()

    const running = run(flow, model)
    await settle()
    expect(model.held.map(h => h.call.messages.at(-1)!.content)).toEqual(['Work on x (1 of 3)', 'Work on y (2 of 3)', 'Work on z (3 of 3)'])
    model.find('on z').reply('Z')
    model.find('on x').reply('X')
    await settle()
    model.find('on y').reply('Y')
    const result = await running

    expect(result.output).toEqual(['X', 'Y', 'Z'])
    expect(result.steps.filter(step => step.kind === 'loop').map(step => step.detail)).toEqual([
      '3 iterations at the same time',
      'Done after 3 iterations, at the same time'
    ])
  })

  it('goes straight on when a parallel loop has nothing to repeat', async () => {
    const s = start()
    const each = createNode('loop', { key: 'each', mode: 'forEach', items: '[]', parallel: true })
    const work = segment('work', 'never')
    const e = end('{{len(nodes.each.output)}}')
    const flow = flowOf([s, each, work, e], [[s, 'out', each], [each, 'body', work], [work, 'out', each], [each, 'done', e]])

    const result = await run(flow, scriptedModel())

    expect(result.output).toBe(0)
  })

  it('stops the other paths when one fails, unless it has an error path', async () => {
    const s = start()
    const bad = segment('bad', 'Bad', { schema: '{"type":"object"}', retries: 0 })
    const slow = segment('slow', 'Slow')
    const flow = flowOf([s, bad, slow], [[s, 'out', bad], [s, 'out', slow]])
    const model = heldModel()

    const running = run(flow, model)
    await settle()
    model.find('Bad').reply('not json')
    const result = await running

    expect(result.status).toBe('error')
    expect(result.error).toContain('doesn\'t match its schema')
    expect(result.steps.find(step => step.title === 'Segment' && step.nodeId === slow.id)!.status).toBe('stopped')
  })

  it('ends the run, stopping the other paths, when one reaches End', async () => {
    const s = start()
    const quick = end('quick')
    const slow = segment('slow', 'Slow')
    const flow = flowOf([s, quick, slow], [[s, 'out', slow], [s, 'out', quick]])
    const model = heldModel()

    const result = await run(flow, model)

    expect(result.status).toBe('done')
    expect(result.output).toBe('quick')
  })

  it('asks one question at a time', async () => {
    const s = start()
    const first = createNode('ask', { key: 'first', prompt: 'One?' })
    const second = createNode('ask', { key: 'second', prompt: 'Two?' })
    const flow = flowOf([s, first, second], [[s, 'out', first], [s, 'out', second]])
    let open = 0
    let most = 0
    const ask = vi.fn(async () => {
      most = Math.max(most, ++open)
      await settle()
      open--
      return 'ok'
    })

    const result = await run(flow, { ...scriptedModel(), ask })

    expect(result.status).toBe('done')
    expect(ask).toHaveBeenCalledTimes(2)
    expect(most).toBe(1)
  })

  it('stops every path when the run is stopped', async () => {
    const s = start()
    const a = segment('a', 'A')
    const b = segment('b', 'B')
    const controller = new AbortController()
    const model = heldModel()

    const running = run(flowOf([s, a, b], [[s, 'out', a], [s, 'out', b]]), model, 'hi', controller.signal)
    await settle()
    controller.abort()
    const result = await running

    expect(result.status).toBe('stopped')
    expect(result.steps.filter(step => step.kind === 'segment').map(step => step.status)).toEqual(['stopped', 'stopped'])
  })
})

describe('runFlow: up to a segment', () => {
  it('runs only what leads to the segment, then hands it what a run gives it', async () => {
    const s = start()
    const first = segment('first', 'Hello {{input}}')
    const elsewhere = segment('elsewhere', 'Not on the way')
    const target = segment('target', 'Now me', { context: 'window', window: 1 })
    const after = segment('after', 'After')
    const flow = flowOf([s, first, elsewhere, target, after], [[s, 'out', first], [s, 'out', elsewhere], [first, 'out', target], [target, 'out', after]])
    const model = scriptedModel('Hi Ada')
    const finish = vi.fn(async (prepared: PreparedSegment) => {
      expect(prepared.history).toEqual([{ role: 'assistant', content: 'Hi Ada' }])
      expect(prepared.scope.input).toBe('Ada')
      return { text: 'streamed' }
    })

    const result = await runFlow({ flow, model: 'm', input: 'Ada', signal: new AbortController().signal, until: target.id }, { ...model, finish })

    expect(result).toMatchObject({ status: 'done', reached: true, output: 'streamed' })
    expect(model.calls).toHaveLength(1)
    expect(result.steps.map(step => step.nodeId)).toEqual([s.id, first.id, target.id])
  })

  it('shows the segment’s reply in the run as it streams', async () => {
    const s = start()
    const target = segment('target', 'Now me')
    const events: RunEvent[] = []
    const finish = async (_: PreparedSegment, __: AbortSignal, stream: (delta: { text?: string }) => void) => {
      stream({ text: 'Hel' })
      stream({ text: 'lo' })
      return { text: 'Hello' }
    }

    await runFlow({ flow: flowOf([s, target], [[s, 'out', target]]), model: 'm', input: '', signal: new AbortController().signal, until: target.id }, { ...scriptedModel(), finish, onEvent: event => events.push(event) })

    expect(events.filter(event => event.type === 'delta').map(event => event.type === 'delta' && event.text)).toEqual(['Hel', 'lo'])
  })

  it('reuses replies for steps sent exactly the same thing', async () => {
    const s = start()
    const first = segment('first', 'Plan')
    const target = segment('target', 'Answer')
    const flow = flowOf([s, first, target], [[s, 'out', first], [first, 'out', target]])
    const store = new Map<string, CachedReply>()
    const cache = { get: (key: string) => store.get(key), set: (key: string, reply: CachedReply) => void store.set(key, reply) }
    const model = scriptedModel('the plan')
    const finish = async () => ({ text: 'answer' })

    await runFlow({ flow, model: 'm', input: '', signal: new AbortController().signal, until: target.id }, { ...model, cache, finish })
    const again = await runFlow({ flow, model: 'm', input: '', signal: new AbortController().signal, until: target.id }, { ...model, cache, finish })

    expect(model.calls).toHaveLength(1)
    expect(again.steps[1]).toMatchObject({ text: 'the plan', cached: true })
  })

  it('says when the run went another way', async () => {
    const s = start()
    const check = createNode('condition', { key: 'check', branches: [{ id: 'yes', label: 'Yes', expression: 'false' }] })
    const target = segment('target', 'Me')
    const flow = flowOf([s, check, target], [[s, 'out', check], [check, 'yes', target]])

    const result = await runFlow({ flow, model: 'm', input: '', signal: new AbortController().signal, until: target.id }, { ...scriptedModel(), finish: async () => ({ text: 'x' }) })

    expect(result).toMatchObject({ status: 'done', reached: false })
  })
})

describe('normalizeMessages', () => {
  it('drops empty messages and merges neighbours with the same role', () => {
    expect(normalizeMessages([
      { role: 'system', content: '  ' },
      { role: 'user', content: 'a' },
      { role: 'user', content: 'b ' },
      { role: 'assistant', content: 'c' }
    ])).toEqual([{ role: 'user', content: 'a\n\nb' }, { role: 'assistant', content: 'c' }])
  })
})

/** A flow that can be edited while it runs, the way the run store hands over copies. */
function editable(flow: Flow) {
  let current = flow
  return {
    latest: () => current,
    edit(change: (draft: Flow) => void) {
      const next = structuredClone(current)
      change(next)
      current = next
    }
  }
}

const userText = (flow: Flow, key: string, text: string) => {
  const node = flow.nodes.find(n => n.key === key)
  if (node?.kind === 'segment' && node.blocks[0]?.kind === 'message') node.blocks[0].content = text
}

describe('runFlow: edits while it runs', () => {
  const runLive = (flow: Flow, deps: Pick<RunDeps, 'generate'>, live: ReturnType<typeof editable>) =>
    runFlow({ flow, model: 'default-model', input: 'hi', signal: new AbortController().signal, latest: live.latest }, deps)

  it('uses edits to steps that haven’t run yet, not to the one already sent', async () => {
    const s = start()
    const a = segment('a', 'First')
    const b = segment('b', 'Second')
    const flow = flowOf([s, a, b, end()], [[s, 'out', a], [a, 'out', b]])
    const live = editable(flow)
    const model = heldModel()

    const running = runLive(flow, model, live)
    await settle()
    live.edit((draft) => {
      userText(draft, 'a', 'First, edited too late')
      userText(draft, 'b', 'Second, edited')
    })
    model.find('First').reply('one')
    await settle()
    model.find('Second').reply('two')
    const result = await running

    expect(model.held.map(h => h.call.messages.at(-1)!.content)).toEqual(['First', 'Second, edited'])
    expect(result.transcript.map(m => m.content)).toEqual(['First', 'one', 'Second, edited', 'two'])
  })

  it('follows the connections as they are when a step finishes', async () => {
    const s = start()
    const a = segment('a', 'First')
    const b = segment('b', 'Old next step')
    const c = segment('c', 'New next step')
    const flow = flowOf([s, a, b, c], [[s, 'out', a], [a, 'out', b]])
    const live = editable(flow)
    const model = heldModel()

    const running = runLive(flow, model, live)
    await settle()
    live.edit((draft) => {
      draft.edges = draft.edges.filter(edge => edge.target !== b.id)
      draft.edges.push(createEdge(a.id, 'out', c.id))
    })
    model.find('First').reply('one')
    await settle()
    model.find('New next step').reply('two')
    const result = await running

    expect(result.nodes.c).toMatchObject({ output: 'two' })
    expect(result.nodes.b).toBeUndefined()
  })

  it('sends a segment that waited for its turn with the model as it is when the turn comes', async () => {
    const s = start()
    const a = segment('a', 'Path A')
    const b = segment('b', 'Path B')
    const flow = flowOf([s, a, b], [[s, 'out', a], [s, 'out', b]], createFlowSettings({ concurrency: 1 }))
    const live = editable(flow)
    const model = heldModel()

    const running = runLive(flow, model, live)
    await settle()
    // Only one call at a time: B is waiting behind A.
    expect(model.held).toHaveLength(1)
    live.edit((draft) => {
      userText(draft, 'b', 'Path B, edited while waiting')
      const node = draft.nodes.find(n => n.key === 'b')!
      node.title = 'Renamed'
    })
    model.find('Path A').reply('a')
    await settle()
    model.find('Path B').reply('b')
    const result = await running

    expect(model.held[1]!.call.messages.at(-1)!.content).toBe('Path B, edited while waiting')
    expect(result.steps.find(step => step.nodeId === b.id)!.title).toBe('Renamed')
  })

  it('ends a path whose next step is deleted before it gets there', async () => {
    const s = start()
    const a = segment('a', 'First')
    const b = segment('b', 'Gone')
    const flow = flowOf([s, a, b], [[s, 'out', a], [a, 'out', b]])
    const live = editable(flow)
    const model = heldModel()

    const running = runLive(flow, model, live)
    await settle()
    live.edit((draft) => {
      draft.nodes = draft.nodes.filter(node => node.id !== b.id)
      draft.edges = draft.edges.filter(edge => edge.target !== b.id)
    })
    model.find('First').reply('one')
    const result = await running

    expect(result.status).toBe('done')
    expect(result.output).toBe('one')
    expect(model.held).toHaveLength(1)
  })
})
