import { enableAutoUnmount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import SidePanel from '~/components/SidePanel.vue'
import { useSettingsStore } from '~/stores/settings'
import { mountInApp } from './mount'

enableAutoUnmount(afterEach)

function panel(pinned = true) {
  const state = ref(pinned)
  return mountInApp(defineComponent({
    setup: () => () => h(SidePanel, {
      'id': 'test',
      'side': 'right',
      'title': 'Run',
      'icon': 'i-lucide-workflow',
      'defaultWidth': 300,
      'pinned': state.value,
      'onUpdate:pinned': (value: boolean) => (state.value = value)
    }, () => h('p', 'Contents'))
  }), {}).then(wrapper => ({ wrapper, state }))
}

describe('side panel', () => {
  it('resizes from its inner edge and remembers the width', async () => {
    const { wrapper } = await panel()
    const handle = wrapper.get('[data-testid=side-panel-resize]')

    await handle.trigger('keydown', { key: 'ArrowLeft' })

    expect(useSettingsStore().panelWidths.test).toBe(316)
    expect(wrapper.get('[data-testid=side-panel]').attributes('style')).toContain('width: 316px')
    await handle.trigger('dblclick')
    expect(useSettingsStore().panelWidths.test).toBe(300)
  })

  it('folds to a rail when unpinned, and pins open again', async () => {
    const { wrapper, state } = await panel()

    await wrapper.get('[data-testid=side-panel-pin]').trigger('click')
    expect(state.value).toBe(false)
    expect(wrapper.find('[data-testid=side-panel-rail]').exists()).toBe(true)

    await wrapper.get('[data-testid=side-panel-pin]').trigger('click')
    expect(state.value).toBe(true)
    expect(wrapper.find('[data-testid=side-panel-rail]').exists()).toBe(false)
  })
})
