import { describe, expect, it } from 'vitest'
import { createSection, createSnippet, type SnippetItem } from '~/lib/blocks'
import { addSnippetGroup, snippetGroup } from '~/lib/sidebars'

const texts = (items: SnippetItem[]) => items.map(item => item.kind === 'snippet' ? item.text : `# ${item.title}`)

describe('snippet groups', () => {
  const loose = createSnippet('loose')
  const tone = createSection('Tone')
  const polite = createSnippet('polite')
  const terse = createSnippet('terse')
  const format = createSection('Format')
  const json = createSnippet('as JSON')
  const items = [loose, tone, polite, terse, format, json]

  it('picks a snippet with the heading it is under, or a heading with its snippets', () => {
    expect(snippetGroup(items, terse.id)).toEqual({ section: tone, snippets: [terse], ids: [terse.id] })
    expect(snippetGroup(items, loose.id)).toEqual({ section: null, snippets: [loose], ids: [loose.id] })
    expect(snippetGroup(items, tone.id)).toEqual({ section: tone, snippets: [polite, terse], ids: [tone.id, polite.id, terse.id] })
    expect(snippetGroup(items, format.id)!.snippets).toEqual([json])
    expect(snippetGroup(items, 'missing')).toBeNull()
  })

  it('adds copies under the heading of the same name, with new ids, leaving out snippets already there', () => {
    const target = [createSnippet('mine'), createSection('Tone'), createSnippet('polite'), createSection('Other'), createSnippet('x')]
    const { items: next, added } = addSnippetGroup(target, snippetGroup(items, tone.id)!)
    expect(texts(next)).toEqual(['mine', '# Tone', 'polite', 'terse', '# Other', 'x'])
    expect(added).toBe(1)
    expect(next.find(item => item.kind === 'snippet' && item.text === 'terse')!.id).not.toBe(terse.id)
  })

  it('adds the heading when the target has none of that name, and loose snippets before the first heading', () => {
    const target = [createSnippet('mine'), createSection('Other')]
    expect(texts(addSnippetGroup(target, snippetGroup(items, terse.id)!).items)).toEqual(['mine', '# Other', '# Tone', 'terse'])
    expect(texts(addSnippetGroup(target, snippetGroup(items, loose.id)!).items)).toEqual(['mine', 'loose', '# Other'])
    expect(addSnippetGroup([], snippetGroup(items, format.id)!).added).toBe(2)
  })
})
