import { useLocalStorage } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed } from 'vue'
import { isLocalAddress } from '~/lib/network'
import type { SidebarSide } from '~/lib/workspace'
import { useServices } from '~/services/container'
import { serverAddress, type ServerKind } from '~/services/llm'

/** What earlier versions kept in the webview: recent file paths, and a copy of unsaved work. */
const FORGOTTEN_KEYS = ['ai-editor:autosave', 'ai-editor:recent-files', 'ai-editor:reopen-last-file']
const FORGOTTEN_DATABASE = 'ai-editor'

/** Removes what earlier versions remembered about files. Nothing about them is kept now. */
function forgetFileHistory() {
  try {
    for (const key of FORGOTTEN_KEYS) localStorage.removeItem(key)
    globalThis.indexedDB?.deleteDatabase(FORGOTTEN_DATABASE)
  } catch {
    // Storage may be unavailable; there is then nothing to forget either.
  }
}

/** Per-device preferences, persisted in localStorage. Nothing about files or their contents. */
export const useSettingsStore = defineStore('settings', () => {
  forgetFileHistory()
  /** Where replies come from: LM Studio, or any server with an OpenAI-compatible API. */
  const serverKind = useLocalStorage<ServerKind>('ai-editor:server-kind', 'lmstudio')
  /** LM Studio WebSocket URL; empty means the default local server. */
  const lmStudioUrl = useLocalStorage('ai-editor:lmstudio-url', '')
  /** Base URL of the OpenAI-compatible API. Its API key is kept in the workspace, not here (see the vault store). */
  const openAiUrl = useLocalStorage('ai-editor:openai-url', '')
  const usesOpenAi = computed(() => serverKind.value === 'openai')
  /**
   * Servers on other computers may be used. Off (the default), the app only
   * connects to this computer, and the window's security policy holds it to
   * that too (`plugins/connections.ts`). Written at once, since allowing it reloads the page.
   */
  const allowRemote = useLocalStorage('ai-editor:allow-remote', false, { flush: 'sync' })
  /** The chosen server's address, normalised. */
  const serverUrl = computed(() => serverAddress({ kind: serverKind.value, lmStudioUrl: lmStudioUrl.value, openAiUrl: openAiUrl.value }))
  /** The chosen server is on another computer, and remote servers aren't allowed. */
  const remoteBlocked = computed(() => !allowRemote.value && serverUrl.value !== '' && !isLocalAddress(serverUrl.value))
  /** Changes whenever replies would come from somewhere else, which may have other models. */
  const server = computed(() => `${usesOpenAi.value ? 'openai' : 'lmstudio'} ${serverUrl.value}`)
  /** How the server is named in the UI: LM Studio, or the API's host. */
  const serverName = computed(() => {
    if (!usesOpenAi.value) return 'LM Studio'
    try {
      return new URL(serverUrl.value).host || 'the server'
    } catch {
      return 'the server'
    }
  })
  /** What leaving the model empty means. */
  const anyModelLabel = computed(() => usesOpenAi.value ? 'Server\'s default model' : 'Any loaded model')
  /** Model used for new sessions. */
  const defaultModel = useLocalStorage('ai-editor:default-model', '')
  /** Snippet sidebars that stay open instead of appearing when the pointer nears the edge. */
  const pinnedSidebars = useLocalStorage<Record<SidebarSide, boolean>>(
    'ai-editor:pinned-sidebars',
    { left: false, right: false },
    { mergeDefaults: true }
  )

  /** Side panels' widths in pixels, by panel. */
  const panelWidths = useLocalStorage<Record<string, number>>('ai-editor:panel-widths', {})
  /** The run panel stays open beside the canvas, rather than folding to the edge. */
  const runPanelPinned = useLocalStorage('ai-editor:run-panel-pinned', true)
  /** A zoomed-in node's settings column (segments, knowledge) is shown, and stays open rather than folding to the edge. */
  const nodeSettingsOpen = useLocalStorage('ai-editor:node-settings-open', true)
  const nodeSettingsPinned = useLocalStorage('ai-editor:node-settings-pinned', true)

  /**
   * Allows or stops using servers on other computers. Stopping applies at once.
   * The window's policy can't be relaxed while the page is loaded, so allowing
   * them asks first and then reloads it. `false` if the user kept it as it was.
   */
  async function setAllowRemote(allow: boolean): Promise<boolean> {
    if (allow === allowRemote.value) return true
    if (!allow) {
      allowRemote.value = false
      return true
    }
    const { dialogs, page } = useServices()
    const confirmed = await dialogs.confirm({
      title: 'Allow remote servers?',
      description: 'What a flow sends to the model (prompts, and the memory and knowledge put into them) goes to whichever server you choose, which may be on another computer. The window reloads to allow this: running flows stop, and your work is kept.',
      confirmLabel: 'Allow and reload'
    })
    if (!confirmed) return false
    allowRemote.value = true
    await page.reload()
    return true
  }

  return {
    serverKind,
    lmStudioUrl,
    openAiUrl,
    usesOpenAi,
    allowRemote,
    serverUrl,
    remoteBlocked,
    server,
    serverName,
    anyModelLabel,
    defaultModel,
    pinnedSidebars,
    panelWidths,
    runPanelPinned,
    nodeSettingsOpen,
    nodeSettingsPinned,
    setAllowRemote
  }
})
