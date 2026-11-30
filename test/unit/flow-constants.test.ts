import { describe, expect, it } from 'vitest'
import { createBlock } from '~/lib/blocks'
import { evaluateConstants, toConstantText, toExpression } from '~/lib/flow/constants'
import { runFlow, type GenerateCall } from '~/lib/flow/engine'
import { canConnect, hasFlowInput, outputHandles } from '~/lib/flow/graph'
import { createEdge, createFlowSettings, createNode, type Flow, type FlowNode } from '~/lib/flow/types'
import { validateFlow } from '~/lib/flow/validate'

const flowOf = (nodes: FlowNode[], edges: Flow['edges'] = []): Flow => ({ settings: createFlowSettings(), nodes, edges })

const constants = (key: string, values: Record<string, string>) => createNode('set', {
  key,
  title: 'Constants',
  constant: true,
  assignments: Object.entries(values).map(([name, expression]) => ({ id: name, name, expression }))
})

describe('constants', () => {
  it('are text, numbers, or any value from a placeholder, using the input and earlier constants', () => {
    const flow = flowOf([
      constants('settings', { tone: 'Friendly, no jargon.', limit: '120', colours: '{{["red", "green"]}}' }),
      constants('more', { topic: 'About {{input}}', shout: '{{upper(const.tone)}}' })
    ])
    expect(evaluateConstants(flow, 'bees')).toEqual({
      tone: 'Friendly, no jargon.',
      limit: 120,
      colours: ['red', 'green'],
      topic: 'About bees',
      shout: 'FRIENDLY, NO JARGON.'
    })
  })

  it('reach every step of a run, from segments to conditions and the end', async () => {
    const start = createNode('start', { key: 'start' })
    const writer = createNode('segment', { key: 'writer', blocks: [createBlock('user', 'Write about {{input}}. {{const.tone}}')] })
    const check = createNode('condition', { key: 'check', branches: [{ id: 'long', label: 'Long', expression: 'len(last) > const.limit' }] })
    const end = createNode('end', { key: 'end', output: 'short, under {{const.limit}}' })
    const long = createNode('end', { key: 'long_end', output: 'too long' })
    const flow = flowOf(
      [start, constants('settings', { tone: 'Be brief.', limit: '20' }), writer, check, end, long],
      [createEdge(start.id, 'out', writer.id), createEdge(writer.id, 'out', check.id), createEdge(check.id, 'long', long.id), createEdge(check.id, 'else', end.id)]
    )
    const calls: GenerateCall[] = []
    const generate = async (call: GenerateCall) => {
      calls.push(call)
      call.onText('Bees make honey.')
      return { stopReason: 'eosFound' }
    }

    const result = await runFlow({ flow, model: 'm', input: 'bees', signal: new AbortController().signal }, { generate })

    expect(calls[0]!.messages.at(-1)!.content).toBe('Write about bees. Be brief.')
    expect(result.output).toBe('short, under 20')
    expect(result.steps.some(step => step.kind === 'set')).toBe(false)
  })

  it('stop a run before it starts when one can’t be worked out', async () => {
    const start = createNode('start', { key: 'start' })
    const flow = flowOf([start, constants('settings', { broken: '{{nope(1)}}' })])
    const generate = async () => ({ stopReason: 'eosFound' })

    const result = await runFlow({ flow, model: 'm', input: '', signal: new AbortController().signal }, { generate })

    expect(result.status).toBe('error')
    expect(result.error).toMatch(/Constant “broken”/)
  })

  it('aren’t a step: nothing connects to or from them', () => {
    const start = createNode('start', { key: 'start' })
    const node = constants('settings', { a: '1' })
    const flow = flowOf([start, node])
    expect(hasFlowInput(node)).toBe(false)
    expect(outputHandles(node)).toEqual([])
    expect(canConnect(flow, { source: start.id, sourceHandle: 'out', target: node.id, targetHandle: null })).toBe(false)
  })

  it('are checked for clashing names, bad placeholders and references to missing ones', () => {
    const user = createNode('segment', { key: 'user', blocks: [createBlock('user', '{{const.missing}} {{const.tone}}')] })
    const start = createNode('start', { key: 'start' })
    const messages = validateFlow(flowOf([
      start,
      constants('one', { tone: 'a', bad: '{{1 +}}' }),
      constants('two', { tone: 'b' }),
      user
    ], [createEdge(start.id, 'out', user.id)])).map(issue => issue.message)

    expect(messages).toEqual(expect.arrayContaining([
      expect.stringMatching(/two constants called “tone”/),
      expect.stringMatching(/bad: \{\{1 \+\}\}/),
      expect.stringMatching(/refers to const\.missing/)
    ]))
    expect(messages.join('\n')).not.toMatch(/const\.tone/)
    expect(messages.join('\n')).not.toMatch(/never reached/)
  })

  it('turn into variables and back without changing their values', () => {
    for (const [expression, text] of [['"Hello there"', 'Hello there'], ['42', '42'], ['upper(input)', '{{upper(input)}}'], ['', '']] as const) {
      expect(toConstantText(expression)).toBe(text)
      expect(toExpression(text)).toBe(expression)
    }
  })
})
