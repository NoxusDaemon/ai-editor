import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SessionTabs from '~/components/SessionTabs.vue'
import SnippetSidebar from '~/components/SnippetSidebar.vue'
import WelcomeScreen from '~/components/WelcomeScreen.vue'
import { createSnippet } from '~/lib/workspace'
import { useSettingsStore } from '~/stores/settings'
import { useTransferStore } from '~/stores/transfer'
import { useVaultStore } from '~/stores/vault'
import { useWorkspaceStore } from '~/stores/workspace'
import { createFakeServices } from '../unit/fakes'
import { mountInApp } from './mount'

enableAutoUnmount(afterEach)

const OTHER = { path: 'C:/other.aivault', name: 'other.aivault', windows: 1 }

/** Elements Nuxt UI renders in a portal (menus), outside the wrapper. */
const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role=menuitem]')]
const item = (label: string) => menuItems().find(element => element.textContent?.trim() === label)

async function openSubmenu(label: string) {
  item(label)!.click()
  await flushPromises()
}

describe('copying and moving to another window\'s workspace', () => {
  let services: ReturnType<typeof createFakeServices>

  beforeEach(() => {
    services = createFakeServices()
    useWorkspaceStore().replaceAll([])
    useWorkspaceStore().setSidebar('left', [])
    useVaultStore().others = []
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('copies or moves a tab to a workspace open in another window, from its context menu', async () => {
    const workspace = useWorkspaceStore()
    useVaultStore().others = [OTHER]
    const send = vi.spyOn(useTransferStore(), 'sendSessions').mockResolvedValue(true)
    const wrapper = await mountInApp(SessionTabs)

    await wrapper.get('[data-testid=session-tab]').trigger('contextmenu', { clientX: 10, clientY: 10 })
    await flushPromises()
    await openSubmenu('Copy to')
    item('other.aivault')!.click()
    await flushPromises()
    expect(send).toHaveBeenCalledWith([workspace.activeId], OTHER, 'copy')

    await wrapper.get('[data-testid=session-tab]').trigger('contextmenu', { clientX: 10, clientY: 10 })
    await flushPromises()
    await openSubmenu('Move to')
    item('other.aivault')!.click()
    await flushPromises()
    expect(send).toHaveBeenLastCalledWith([workspace.activeId], OTHER, 'move')
  })

  it('offers a new window when no other workspace is open', async () => {
    const wrapper = await mountInApp(SessionTabs)
    await wrapper.get('[data-testid=session-tab]').trigger('contextmenu', { clientX: 10, clientY: 10 })
    await flushPromises()
    await openSubmenu('Copy to')
    expect(document.body.textContent).toContain('No other workspace is open')
    item('New window')!.click()
    await flushPromises()
    expect(services.windows.open).toHaveBeenCalled()
  })

  it('copies a snippet from its context menu', async () => {
    const snippet = createSnippet('be brief')
    useWorkspaceStore().setSidebar('left', [snippet])
    // A pinned sidebar stays open without the pointer over it.
    useSettingsStore().pinnedSidebars = { left: true, right: false }
    useVaultStore().others = [OTHER]
    const send = vi.spyOn(useTransferStore(), 'sendSnippets').mockResolvedValue(true)
    const wrapper = await mountInApp(SnippetSidebar, { side: 'left' })

    await wrapper.get('[data-testid=snippet]').trigger('contextmenu', { clientX: 10, clientY: 10 })
    await flushPromises()
    expect(menuItems().map(element => element.textContent?.trim())).toEqual(['Copy to', 'Move to'])
    await openSubmenu('Copy to')
    item('other.aivault')!.click()
    await flushPromises()
    expect(send).toHaveBeenCalledWith('left', snippet.id, OTHER, 'copy')
  })

  it('lists workspaces open in other windows on the start screen, to show without a password', async () => {
    const vault = useVaultStore()
    vault.others = [OTHER]
    const openShared = vi.spyOn(vault, 'openShared').mockResolvedValue(true)
    const wrapper = await mountInApp(WelcomeScreen)

    const button = wrapper.get('[data-testid=open-shared]')
    expect(button.text()).toBe('other.aivault')
    await button.trigger('click')
    expect(openShared).toHaveBeenCalledWith(OTHER)
  })
})
