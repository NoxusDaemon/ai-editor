import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { useSettingsStore } from '~/stores/settings'
import { createFakeServices } from './fakes'

describe('settings store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('only allows servers on this computer at first, and says when the chosen one isn\'t', () => {
    createFakeServices()
    const settings = useSettingsStore()
    expect(settings.allowRemote).toBe(false)
    expect(settings.remoteBlocked).toBe(false)

    settings.serverKind = 'openai'
    settings.openAiUrl = 'https://api.example.com/v1/'
    expect(settings.serverUrl).toBe('https://api.example.com/v1')
    expect(settings.remoteBlocked).toBe(true)
    settings.openAiUrl = 'http://127.0.0.1:11434/v1'
    expect(settings.remoteBlocked).toBe(false)
  })

  it('stops remote servers at once, but asks before allowing them and reloading', async () => {
    const { dialogs, page } = createFakeServices()
    const settings = useSettingsStore()

    dialogs.confirm.mockResolvedValueOnce(false)
    expect(await settings.setAllowRemote(true)).toBe(false)
    expect(settings.allowRemote).toBe(false)
    expect(page.reload).not.toHaveBeenCalled()

    expect(await settings.setAllowRemote(true)).toBe(true)
    expect(dialogs.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ confirmLabel: 'Allow and reload' }))
    expect(settings.allowRemote).toBe(true)
    expect(page.reload).toHaveBeenCalledTimes(1)

    expect(await settings.setAllowRemote(false)).toBe(true)
    expect(settings.allowRemote).toBe(false)
    expect(dialogs.confirm).toHaveBeenCalledTimes(2)
    expect(page.reload).toHaveBeenCalledTimes(1)
  })
})
