import { describe, expect, it } from 'vitest'
import FlowValueTree from '~/components/flow/FlowValueTree.vue'
import { mountInApp } from './mount'

describe('value tree', () => {
  it('folds lists and objects, with the top level open', async () => {
    const wrapper = await mountInApp(FlowValueTree, { value: { draft: { score: 7, tags: ['a', 'b'] }, note: 'Two\nlines' } })

    const trees = wrapper.findAll('details')
    expect(trees).toHaveLength(3)
    expect(trees[0]!.attributes('open')).toBeDefined()
    expect(trees[1]!.attributes('open')).toBeUndefined()
    expect(wrapper.text()).toContain('draft{2}')
    expect(wrapper.text()).toContain('tags[2]')
    expect(wrapper.text()).toContain('note:Two\nlines')
  })
})
