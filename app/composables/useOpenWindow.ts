import { errorMessage, useServices } from '~/services/container'

/** Opens another app window, which can show the same workspace or another. */
export function useOpenWindow() {
  return async () => {
    const { windows, dialogs } = useServices()
    try {
      await windows.open()
    } catch (error) {
      dialogs.notify({ title: 'Could not open a window', description: errorMessage(error), color: 'error' })
    }
  }
}
