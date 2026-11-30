/**
 * Snippets copied or moved from one workspace's sidebars to another's: a
 * snippet, or a section heading with the snippets under it.
 */
import { createId, type Snippet, type SnippetItem, type SnippetSection } from './blocks'

/** Snippets and the section heading they are under (`null` above the first heading). */
export interface SnippetGroup {
  section: SnippetSection | null
  snippets: Snippet[]
  /** The items picked: a snippet, or a heading and everything under it. */
  ids: string[]
}

/** The snippet `id`, or the section `id` with its snippets, as a group; `null` if there is no such item. */
export function snippetGroup(items: readonly SnippetItem[], id: string): SnippetGroup | null {
  const index = items.findIndex(item => item.id === id)
  const item = items[index]
  if (!item) return null
  if (item.kind === 'snippet') {
    const heading = items.slice(0, index).findLast(other => other.kind === 'section')
    return { section: heading?.kind === 'section' ? heading : null, snippets: [item], ids: [id] }
  }
  const end = items.findIndex((other, i) => i > index && other.kind === 'section')
  const snippets = items.slice(index + 1, end === -1 ? undefined : end).filter((other): other is Snippet => other.kind === 'snippet')
  return { section: item, snippets, ids: [id, ...snippets.map(snippet => snippet.id)] }
}

/**
 * Adds copies (with new ids) of a group's snippets to `items`: under the
 * section with the same title if there is one, else under a copy of the
 * heading added at the end; snippets without a heading go before the first
 * heading. Snippets whose text is already there are left out.
 */
export function addSnippetGroup(items: readonly SnippetItem[], group: SnippetGroup): { items: SnippetItem[], added: number } {
  const known = new Set(items.flatMap(item => item.kind === 'snippet' ? [item.text] : []))
  const copies = group.snippets.filter(snippet => !known.has(snippet.text)).map(snippet => ({ ...snippet, id: createId() }))
  const next = [...items]
  const firstHeading = next.findIndex(item => item.kind === 'section')
  if (!group.section) {
    next.splice(firstHeading === -1 ? next.length : firstHeading, 0, ...copies)
    return { items: next, added: copies.length }
  }
  const title = group.section.title
  const heading = next.findIndex(item => item.kind === 'section' && item.title === title)
  if (heading === -1) {
    next.push({ ...group.section, id: createId() }, ...copies)
    return { items: next, added: copies.length + 1 }
  }
  const end = next.findIndex((item, i) => i > heading && item.kind === 'section')
  next.splice(end === -1 ? next.length : end, 0, ...copies)
  return { items: next, added: copies.length }
}
