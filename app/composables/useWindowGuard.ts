import { useEventListener } from '@vueuse/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { useServices } from '~/services/container'

/**
 * Keeps the window title in sync, writes the workspace's last changes and
 * closes it when the window closes, and clears text copied from the app off
 * the clipboard. After the page reloads, picks the open workspace up again.
 */
export function useWindowGuard() {
  const vault = useVaultStore()
  const title = computed(() => vault.isOpen ? `${vault.fileName} — AI Editor` : 'AI Editor')

  useCopyTracking()

  const appWindow = getCurrentWindow()
  watch(title, value => void appWindow.setTitle(value), { immediate: true })

  // Hear what other windows change first, then show the workspace a reload left open in the app.
  onMounted(async () => {
    await vault.listen().catch(() => {})
    await vault.resume()
  })
  // Before a reload, send the last edits rather than wait for the usual short delay.
  useEventListener(window, 'beforeunload', () => void vault.flush())

  let unlisten: (() => void) | undefined
  onMounted(async () => {
    unlisten = await appWindow.onCloseRequested(async (event) => {
      // Asks first if the last changes couldn't be written.
      if (!await vault.close()) {
        event.preventDefault()
        return
      }
      // The window closes once this handler returns.
      await clearCopiedText(useServices().clipboard)
    })
  })
  onBeforeUnmount(() => unlisten?.())
}
