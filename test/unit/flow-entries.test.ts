import { describe, expect, it } from 'vitest'
import { mergeEntries, readableEntries, readableEntry } from '~/lib/flow/entries'

describe('memory entries', () => {
  it('applies a run’s additions and removals on top of edits made while it ran', () => {
    const base = ['Likes tea', 'Lives in York', 'Old']
    const ran = ['Likes tea', 'Lives in York', 'Has a cat'] // the run forgot "Old" and added a fact
    const current = ['Likes green tea', 'Lives in York', 'Old', 'Typed by hand'] // edited and added by hand meanwhile
    expect(mergeEntries(base, ran, current)).toEqual(['Likes green tea', 'Lives in York', 'Typed by hand', 'Has a cat'])
  })

  it('keeps an entry removed by hand removed', () => {
    expect(mergeEntries(['A', 'B'], ['A', 'B', 'C'], ['A'])).toEqual(['A', 'C'])
  })

  it('turns JSON entries into readable text and leaves others alone', () => {
    expect(readableEntry('{"mood":"calm","topics":["tea"]}')).toBe('Mood: calm\nTopics: tea')
    expect(readableEntry('[not json')).toBe('[not json')
    expect(readableEntry('Plain fact')).toBe('Plain fact')
    expect(readableEntries(['{"items":[{"name":"Ada"},{"name":"Bob"}]}', 'Plain'])).toEqual(['Name: Ada', 'Name: Bob', 'Plain'])
  })
})
