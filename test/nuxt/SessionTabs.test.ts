import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SessionTabs from '~/components/SessionTabs.vue'
import { useServices } from '~/services/container'
import { useWorkspaceStore } from '~/stores/workspace'
import { mountInApp } from './mount'

enableAutoUnmount(afterEach)

async function mountTabs() {
  const wrapper = await mountInApp(SessionTabs)
  const tabs = () => wrapper.findAll('[data-testid=session-tab]')
  return { wrapper, tabs, titles: () => tabs().map(t => t.text()) }
}

/** Elements Nuxt UI renders in a portal (menus, popovers), outside the wrapper. */
const portalled = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]

async function openArchive(wrapper: Awaited<ReturnType<typeof mountTabs>>['wrapper']) {
  await wrapper.get('[data-testid=archive-button]').trigger('click')
  await flushPromises()
  return () => portalled('[data-testid=archived-session]')
}

describe('SessionTabs', () => {
  beforeEach(() => {
    useWorkspaceStore().replaceAll([])
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('adds and selects sessions, and archives one with its X or a middle click', async () => {
    const workspace = useWorkspaceStore()
    const { wrapper, tabs, titles } = await mountTabs()

    await wrapper.get('[data-testid=add-session]').trigger('click')
    await wrapper.get('[data-testid=add-session]').trigger('click')
    expect(titles()).toEqual(['Session 1', 'Session 2', 'Session 3'])
    expect(tabs()[2]!.attributes('aria-selected')).toBe('true')

    await tabs()[0]!.trigger('click')
    expect(workspace.activeSession.title).toBe('Session 1')

    // Nothing is asked: archiving loses nothing.
    const confirm = vi.spyOn(useServices().dialogs, 'confirm')
    workspace.updateFlowSettings(workspace.activeId, { system: 'Be terse' })
    await tabs()[0]!.get('[data-testid=archive-session]').trigger('click')
    expect(titles()).toEqual(['Session 2', 'Session 3'])
    expect(workspace.activeSession.title).toBe('Session 2')

    await tabs()[1]!.trigger('auxclick', { button: 1 })
    expect(titles()).toEqual(['Session 2'])

    expect(confirm).not.toHaveBeenCalled()
    expect(workspace.archivedSessions.map(s => s.title).sort()).toEqual(['Session 1', 'Session 3'])
    expect(workspace.findSession(workspace.archivedSessions.find(s => s.title === 'Session 1')!.id)!.flow.settings.system).toBe('Be terse')
    expect(wrapper.get('[data-testid=archive-button]').text()).toBe('2')
  })

  it('opens an archived session again from the archive list', async () => {
    const workspace = useWorkspaceStore()
    const first = workspace.sessions[0]!
    workspace.addSession()
    workspace.archiveSession(first.id)
    const { wrapper, titles } = await mountTabs()
    expect(titles()).toEqual(['Session 2'])

    const rows = await openArchive(wrapper)
    expect(rows().map(row => row.textContent)).toEqual([expect.stringContaining('Session 1')])
    rows()[0]!.querySelector<HTMLElement>('[data-testid=reopen-session]')!.click()
    await flushPromises()

    expect(titles()).toEqual(['Session 2', 'Session 1'])
    expect(workspace.activeId).toBe(first.id)
    expect(workspace.archivedSessions).toEqual([])
  })

  it('deletes an archived session from the archive list, asking first if it has content', async () => {
    const workspace = useWorkspaceStore()
    const first = workspace.sessions[0]!
    workspace.addSession()
    workspace.updateFlowSettings(first.id, { system: 'Be terse' })
    workspace.archiveSession(first.id)
    const confirm = vi.spyOn(useServices().dialogs, 'confirm').mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const { wrapper, titles } = await mountTabs()
    const rows = await openArchive(wrapper)
    const deleteButton = () => rows()[0]!.querySelector<HTMLElement>('[data-testid=delete-archived]')!

    deleteButton().click()
    await flushPromises()
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Delete Session 1?', danger: true }))
    expect(workspace.findSession(first.id)).toBeDefined()

    deleteButton().click()
    await flushPromises()
    expect(workspace.findSession(first.id)).toBeUndefined()
    expect(titles()).toEqual(['Session 2'])
    expect(portalled('[data-testid=archive-list]')[0]!.textContent).toContain('Nothing archived')
  })

  it('filters a long archive by name', async () => {
    const workspace = useWorkspaceStore()
    for (let i = 0; i < 7; i++) workspace.archiveSession(workspace.activeId)
    const { wrapper } = await mountTabs()
    const rows = await openArchive(wrapper)
    expect(rows()).toHaveLength(7)

    const filter = portalled('input[aria-label="Find an archived session"]')[0] as HTMLInputElement
    filter.value = 'session 3'
    filter.dispatchEvent(new Event('input'))
    await flushPromises()

    expect(rows().map(row => row.querySelector('span')!.textContent)).toEqual(['Session 3'])
  })

  it('deletes a tab from its context menu, asking first if it has content', async () => {
    const workspace = useWorkspaceStore()
    const first = workspace.sessions[0]!
    const second = workspace.addSession()
    workspace.updateFlowSettings(first.id, { system: 'Be terse' })
    const confirm = vi.spyOn(useServices().dialogs, 'confirm').mockResolvedValue(true)
    const { tabs, titles } = await mountTabs()

    async function choose(tab: number, label: string) {
      await tabs()[tab]!.trigger('contextmenu', { clientX: 10, clientY: 10 })
      await flushPromises()
      const items = portalled('[role=menuitem]')
      expect(items.map(item => item.textContent?.trim())).toEqual(['Rename', 'Duplicate', 'Copy to', 'Move to', 'Archive', 'Delete'])
      items.find(item => item.textContent?.trim() === label)!.click()
      await flushPromises()
    }

    await choose(1, 'Delete')
    expect(confirm).not.toHaveBeenCalled()
    expect(workspace.findSession(second.id)).toBeUndefined()

    await choose(0, 'Delete')
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Delete Session 1?' }))
    expect(workspace.findSession(first.id)).toBeUndefined()
    // The last tab went, so a new session took its place; nothing was archived.
    expect(titles()).toHaveLength(1)
    expect(workspace.archivedSessions).toEqual([])
  })

  it('archives a tab from its context menu', async () => {
    const workspace = useWorkspaceStore()
    const first = workspace.sessions[0]!
    workspace.addSession()
    const { tabs, titles } = await mountTabs()

    await tabs()[0]!.trigger('contextmenu', { clientX: 10, clientY: 10 })
    await flushPromises()
    portalled('[role=menuitem]').find(item => item.textContent?.trim() === 'Archive')!.click()
    await flushPromises()

    expect(titles()).toEqual(['Session 2'])
    expect(workspace.archivedSessions.map(s => s.id)).toEqual([first.id])
  })

  it('archives the focused tab with Delete, and deletes it with Shift+Delete', async () => {
    const workspace = useWorkspaceStore()
    const first = workspace.sessions[0]!
    const second = workspace.addSession()
    workspace.select(first.id)
    const { tabs, titles } = await mountTabs()

    await tabs()[0]!.trigger('keydown', { key: 'Delete' })
    expect(titles()).toEqual(['Session 2'])
    expect(workspace.archivedSessions.map(s => s.id)).toEqual([first.id])

    await tabs()[0]!.trigger('keydown', { key: 'Delete', shiftKey: true })
    await flushPromises()
    expect(workspace.findSession(second.id)).toBeUndefined()
    expect(workspace.archivedSessions.map(s => s.id)).toEqual([first.id])
    expect(titles()).toHaveLength(1)
  })

  it('supports keyboard navigation and renaming', async () => {
    const workspace = useWorkspaceStore()
    workspace.addSession()
    workspace.select(workspace.sessions[0]!.id)
    const { wrapper, tabs } = await mountTabs()

    await tabs()[0]!.trigger('keydown', { key: 'ArrowRight' })
    expect(workspace.activeSession.title).toBe('Session 2')

    await tabs()[1]!.trigger('keydown', { key: 'F2' })
    const input = wrapper.get('input[aria-label="Session name"]')
    await input.setValue('Research')
    await input.trigger('keydown', { key: 'Enter' })

    expect(tabs()[1]!.text()).toBe('Research')
  })

  it('skips archived sessions when moving between tabs', async () => {
    const workspace = useWorkspaceStore()
    const [a, b, c] = [workspace.sessions[0]!, workspace.addSession(), workspace.addSession()]
    workspace.archiveSession(b.id)
    workspace.select(a.id)
    const { tabs } = await mountTabs()

    await tabs()[0]!.trigger('keydown', { key: 'ArrowRight' })
    expect(workspace.activeId).toBe(c.id)
  })
})
