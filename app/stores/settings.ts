import { useLocalStorage } from '@vueuse/core'
import { defineStore } from 'pinia'
import type { SidebarSide } from '~/lib/workspace'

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
  /** LM Studio WebSocket URL; empty means the default local server. */
  const lmStudioUrl = useLocalStorage('ai-editor:lmstudio-url', '')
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

  return { lmStudioUrl, defaultModel, pinnedSidebars, panelWidths, runPanelPinned }
})
