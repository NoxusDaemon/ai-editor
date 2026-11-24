import { describe, expect, it } from 'vitest'
import { createThinkSplitter } from '~/lib/think'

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
