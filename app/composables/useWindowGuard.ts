import { getCurrentWindow } from '@tauri-apps/api/window'
import { useServices } from '~/services/container'

/**
 * Keeps the window title in sync, writes the workspace's last changes and
 * closes it when the window closes, and clears text copied from the app off
 * the clipboard.
 */
export function useWindowGuard() {
  const vault = useVaultStore()
  const title = computed(() => vault.isOpen ? `${vault.fileName} — AI Editor` : 'AI Editor')

  useCopyTracking()

  const appWindow = getCurrentWindow()
  watch(title, value => void appWindow.setTitle(value), { immediate: true })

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
