import { enableAutoUnmount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import SnippetSidebar from '~/components/SnippetSidebar.vue'
import { useWorkspaceStore } from '~/stores/workspace'
import { mountInApp } from './mount'

enableAutoUnmount(afterEach)

/** A drag carrying `data`, as the browser hands it to drop targets. */
function transfer(data: Record<string, string>) {
  return { types: Object.keys(data), getData: (type: string) => data[type] ?? '', dropEffect: 'none' }
}

describe('snippet sidebar', () => {
  it('makes a snippet from text dropped on it, once', async () => {
    const workspace = useWorkspaceStore()
    workspace.setSidebar('left', [])
    const wrapper = await mountInApp(SnippetSidebar, { side: 'left' })
    const zone = wrapper.get('[data-testid=snippet-drop]')

    await zone.trigger('dragover', { dataTransfer: transfer({ 'text/plain': ' Be brief. ' }) })
    expect(zone.classes()).toContain('outline-dashed')
    await zone.trigger('drop', { dataTransfer: transfer({ 'text/plain': ' Be brief. ' }) })
    await zone.trigger('drop', { dataTransfer: transfer({ 'text/plain': 'Be brief.' }) })

    expect(workspace.sidebars.left.map(item => item.kind === 'snippet' && item.text)).toEqual(['Be brief.'])
  })

  it('ignores dropped files', async () => {
    const workspace = useWorkspaceStore()
    workspace.setSidebar('left', [])
    const wrapper = await mountInApp(SnippetSidebar, { side: 'left' })

    await wrapper.get('[data-testid=snippet-drop]').trigger('drop', { dataTransfer: transfer({ 'Files': '', 'text/plain': 'notes.txt' }) })

    expect(workspace.sidebars.left).toEqual([])
  })
})
