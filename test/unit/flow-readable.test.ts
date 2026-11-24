import { describe, expect, it } from 'vitest'
import { fieldLabel, memoryEntries, readableText } from '~/lib/flow/readable'

describe('readable text', () => {
  it('labels fields from camelCase and snake_case', () => {
    expect(fieldLabel('favouriteColour')).toBe('Favourite colour')
    expect(fieldLabel('next_step')).toBe('Next step')
  })

  it('keeps strings, writes objects as lines and nests what does not fit on one', () => {
    expect(readableText('as is')).toBe('as is')
    expect(readableText({
      name: 'Ada',
      likesTea: true,
      tags: ['a', 'b'],
      empty: '',
      address: { city: 'Leeds', zip: null },
      facts: [{ what: 'tea', when: 'mornings' }, 'plain']
    })).toBe([
      'Name: Ada',
      'Likes tea: yes',
      'Tags: a, b',
      'Address:',
      '  City: Leeds',
      'Facts:',
      '  - What: tea',
      '    When: mornings',
      '  - plain'
    ].join('\n'))
  })

  it('drops a single-field wrapper around a list, and saves its items as separate entries', () => {
    const wrapped = { items: [{ name: 'Ada', likes: 'tea' }, { name: 'Bob', likes: 'coffee' }] }
    expect(readableText(wrapped)).not.toContain('Items')
    expect(memoryEntries(wrapped)).toEqual(['Name: Ada\nLikes: tea', 'Name: Bob\nLikes: coffee'])
    expect(memoryEntries({ facts: ['Likes tea', 'Lives in Leeds'] })).toEqual(['Likes tea', 'Lives in Leeds'])
    expect(memoryEntries({ mood: 'calm' })).toEqual(['Mood: calm'])
  })
})
