import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import SettingsPopover from '~/components/SettingsPopover.vue'
import { localOnlyPolicy } from '~/lib/network'
import { useSettingsStore } from '~/stores/settings'
import { useVaultStore } from '~/stores/vault'
import { mountInApp } from './mount'

enableAutoUnmount(afterEach)

const field = (id: string) => document.querySelector<HTMLInputElement>(`input[data-testid=${id}], [data-testid=${id}] input`)

/** Opens the settings with replies coming from an OpenAI-compatible API. */
async function openSettings() {
  const settings = useSettingsStore()
  settings.serverKind = 'openai'
  settings.openAiUrl = 'https://api.example.com/v1/'
  const wrapper = await mountInApp(SettingsPopover)
  await wrapper.get('button[aria-label=Settings]').trigger('click')
  await flushPromises()
  return { settings, vault: useVaultStore() }
}

describe('settings', () => {
  afterEach(() => {
    const settings = useSettingsStore()
    settings.serverKind = 'lmstudio'
    settings.openAiUrl = ''
    const vault = useVaultStore()
    vault.setApiKey('https://api.example.com/v1', '')
    vault.file = null
  })

  it('keeps an API key in the open workspace, for the API address', async () => {
    const { vault } = await openSettings()
    vault.file = { name: 'work.aivault', path: 'C:/work.aivault' }
    await flushPromises()

    const key = field('api-key')!
    expect(field('openai-url')!.value).toBe('https://api.example.com/v1/')
    expect(key.type).toBe('password')
    key.value = 'sk-secret'
    key.dispatchEvent(new Event('input'))
    await flushPromises()

    expect(vault.apiKeys).toEqual({ 'https://api.example.com/v1': 'sk-secret' })
  })

  it('has nowhere to keep an API key without a workspace', async () => {
    await openSettings()
    expect(field('api-key')!.disabled).toBe(true)
    expect(document.body.textContent).toContain('Open a workspace to keep an API key in it.')
  })

  it('holds the window to this computer until remote servers are allowed', async () => {
    const { settings } = await openSettings()
    const policy = document.head.querySelector('meta[data-local-only]')
    expect(policy?.getAttribute('http-equiv')).toBe('Content-Security-Policy')
    expect(policy?.getAttribute('content')).toBe(localOnlyPolicy())

    expect(document.body.textContent).toContain('Not on this computer. Turn on "Allow remote servers" to use it.')
    settings.openAiUrl = 'http://localhost:11434/v1'
    await flushPromises()
    expect(document.body.textContent).not.toContain('Not on this computer')
    expect(document.querySelector('[data-testid=allow-remote][role=switch], [data-testid=allow-remote] [role=switch]')?.getAttribute('aria-checked')).toBe('false')
  })
})
