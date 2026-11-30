import { describe, expect, it } from 'vitest'
import { createThinkSplitter, dropEmptyThink, thinkPrefill } from '~/lib/think'

/** Feeds `pieces` through a splitter and returns what came out of each side. */
function split(pieces: string[]) {
  const out = { text: '', reasoning: '' }
  const splitter = createThinkSplitter(delta => out.text += delta, delta => out.reasoning += delta)
  pieces.forEach(piece => splitter.push(piece))
  splitter.end()
  return out
}

describe('think splitter', () => {
  it('takes reasoning in tags at the start out of the reply', () => {
    expect(split(['<think>\nLet me see.\n</think>\n\nThe answer is 4.'])).toEqual({ reasoning: '\nLet me see.\n', text: 'The answer is 4.' })
  })

  it('finds tags split across pieces', () => {
    expect(split(['\n<th', 'ink>hm', 'm</th', 'ink', '>', '\n\n', 'Yes', '.'])).toEqual({ reasoning: 'hmm', text: 'Yes.' })
  })

  it('passes a reply without reasoning through as it is', () => {
    expect(split(['  Hello', ' <think> is a tag'])).toEqual({ reasoning: '', text: '  Hello <think> is a tag' })
    expect(split(['<thi', 'ng>'])).toEqual({ reasoning: '', text: '<thing>' })
    expect(split(['<t'])).toEqual({ reasoning: '', text: '<t' })
  })

  it('keeps reasoning that never ends as reasoning', () => {
    expect(split(['<think>still going</th'])).toEqual({ reasoning: 'still going</th', text: '' })
  })
})

describe('carrying reasoning on', () => {
  it('splits a reply that starts part-way through its reasoning at the closing tag', () => {
    const out = { text: '', reasoning: '' }
    const splitter = createThinkSplitter(delta => out.text += delta, delta => out.reasoning += delta, { thinking: true })
    for (const piece of [' and so', ' on.</thi', 'nk>\n\n', 'Done.']) splitter.push(piece)
    splitter.end()
    expect(out).toEqual({ reasoning: ' and so on.', text: 'Done.' })
  })

  it('writes the reasoning in tags before the reply so far, left open to carry it on', () => {
    expect(thinkPrefill('\nFirst this.\n', false, 'The answer')).toBe('<think>\nFirst this.\n</think>\n\nThe answer')
    expect(thinkPrefill('\nFirst this, then', true, '')).toBe('<think>\nFirst this, then')
    expect(thinkPrefill('', false, 'The answer')).toBe('The answer')
    expect(thinkPrefill('  ', false, '')).toBe('')
  })

  it('takes an empty reasoning section a prompt template added off the end', () => {
    expect(dropEmptyThink('<|im_start|>assistant\n<think>\n\n</think>\n\n')).toBe('<|im_start|>assistant\n')
    expect(dropEmptyThink('<|im_start|>assistant\n<think>\n')).toBe('<|im_start|>assistant\n')
    expect(dropEmptyThink('<|im_start|>assistant\n')).toBe('<|im_start|>assistant\n')
    expect(dropEmptyThink('<think>kept</think>\n')).toBe('<think>kept</think>\n')
  })
})
