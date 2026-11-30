import { describe, expect, it } from 'vitest'
import { reactive } from 'vue'
import { deepEqual, merge3, mergeOrder, reconcile } from '~/lib/merge'

const node = <T extends object = object>(id: string, title = id, extra?: T) => ({ id, title, ...extra }) as { id: string, title: string } & T

describe('deepEqual', () => {
  it('compares JSON values by content', () => {
    expect(deepEqual({ a: [1, { b: 'x' }] }, { a: [1, { b: 'x' }] })).toBe(true)
    expect(deepEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false)
    expect(deepEqual([1, 2], { 0: 1, 1: 2 })).toBe(false)
    expect(deepEqual(null, {})).toBe(false)
  })
})

describe('merge3', () => {
  it('keeps changes each side made to different keys', () => {
    const base = { title: 'A', model: 'm', settings: { system: '', temperature: 1 } }
    const ours = { ...base, title: 'Renamed here', settings: { system: '', temperature: 0.5 } }
    const theirs = { ...base, model: 'other', settings: { system: 'Be terse', temperature: 1 } }
    expect(merge3(base, ours, theirs)).toEqual({
      value: { title: 'Renamed here', model: 'other', settings: { system: 'Be terse', temperature: 0.5 } },
      conflicts: []
    })
  })

  it('merges lists of items with ids item by item: additions, deletions and edits on both sides', () => {
    const base = { nodes: [node('start'), node('a'), node('b'), node('end')] }
    // Here: a renamed, b deleted, c added after a.
    const ours = { nodes: [node('start'), node('a', 'A here'), node('c'), node('end')] }
    // There: end renamed, d added at the end.
    const theirs = { nodes: [node('start'), node('a'), node('b'), node('end', 'Finish'), node('d')] }
    const { value, conflicts } = merge3(base, ours, theirs)
    expect(conflicts).toEqual([])
    expect(value.nodes).toEqual([node('start'), node('a', 'A here'), node('c'), node('end', 'Finish'), node('d')])
  })

  it('keeps an item one side deleted if the other changed it', () => {
    const base = { nodes: [node('a'), node('b')] }
    const ours = { nodes: [node('a')] }
    const theirs = { nodes: [node('a'), node('b', 'streamed into')] }
    expect(merge3(base, ours, theirs).value.nodes).toEqual([node('a'), node('b', 'streamed into')])
  })

  it('takes their order when they rearranged, and ours when only we did', () => {
    const base = { items: [node('a'), node('b'), node('c')] }
    const reordered = { items: [node('c'), node('a'), node('b')] }
    expect(merge3(base, reordered, base).value.items.map(i => i.id)).toEqual(['c', 'a', 'b'])
    expect(merge3(base, base, reordered).value.items.map(i => i.id)).toEqual(['c', 'a', 'b'])
    expect(merge3(base, { items: [...base.items, node('mine')] }, reordered).value.items.map(i => i.id)).toEqual(['c', 'a', 'b', 'mine'])
  })

  it('reports a value both sides changed differently and keeps theirs', () => {
    const base = { nodes: [node('a', 'Original')] }
    const { value, conflicts } = merge3(base, { nodes: [node('a', 'Mine')] }, { nodes: [node('a', 'Theirs')] })
    expect(value.nodes[0]!.title).toBe('Theirs')
    expect(conflicts).toEqual(['nodes[a].title'])
  })

  it('can keep both versions of an item both sides changed', () => {
    const base = { left: [node('s1', 'polite'), node('s2', 'terse')] }
    const ours = { left: [node('s1', 'very polite'), node('s2', 'terse')] }
    const theirs = { left: [node('s1', 'rude'), node('s2', 'terse')] }
    const { value, conflicts } = merge3(base, ours, theirs, { copy: item => ({ ...item, id: `${item.id}-copy` }) })
    expect(value.left).toEqual([node('s1', 'rude'), node('s1-copy', 'very polite'), node('s2', 'terse')])
    expect(conflicts).toHaveLength(1)
  })

  it('treats lists without ids as single values', () => {
    const base = { entries: ['a'] }
    expect(merge3(base, { entries: ['a', 'b'] }, base).value.entries).toEqual(['a', 'b'])
    expect(merge3(base, { entries: ['a', 'b'] }, { entries: ['a', 'c'] }).conflicts).toEqual(['entries'])
  })

  it('drops a key one side removed', () => {
    const base = { archivedAt: 5, title: 'A' }
    expect(merge3(base, { title: 'A' }, { archivedAt: 5, title: 'B' }).value).toEqual({ title: 'B' })
  })
})

describe('mergeOrder', () => {
  it('places what only one side has after the item it follows there', () => {
    expect(mergeOrder(['a', 'b'], ['a', 'x', 'b'], ['a', 'b', 'y'], new Set(['a', 'b', 'x', 'y']))).toEqual(['a', 'x', 'b', 'y'])
    // Added last on both sides: ours, then theirs.
    expect(mergeOrder([], ['x'], ['y'], new Set(['x', 'y']))).toEqual(['x', 'y'])
    expect(mergeOrder(['a', 'b'], ['a', 'b'], ['y', 'a', 'b'], new Set(['a', 'b', 'y']))).toEqual(['y', 'a', 'b'])
    expect(mergeOrder(['a', 'b'], ['b', 'a'], ['a', 'b'], new Set(['a']))).toEqual(['a'])
  })
})

describe('reconcile', () => {
  it('changes an object in place, keeping unchanged parts and list items by id', () => {
    const target = reactive({
      title: 'A',
      gone: true,
      flow: { nodes: [node('a', 'A', { blocks: [node('b1')] }), node('b', 'b', { blocks: [] as unknown[] })], edges: [] as unknown[] }
    })
    const firstNode = target.flow.nodes[0]
    const blocks = target.flow.nodes[0]!.blocks
    reconcile(target, {
      title: 'B',
      flow: { nodes: [node('c', 'c', { blocks: [] }), node('a', 'A2', { blocks: [node('b1')] })], edges: [] }
    })
    expect(JSON.parse(JSON.stringify(target))).toEqual({
      title: 'B',
      flow: { nodes: [node('c', 'c', { blocks: [] }), node('a', 'A2', { blocks: [node('b1')] })], edges: [] }
    })
    expect(target.flow.nodes[1]).toBe(firstNode)
    expect(target.flow.nodes[1]!.blocks).toBe(blocks)
  })
})
