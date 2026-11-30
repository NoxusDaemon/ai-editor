/**
 * The app's windows. All of them run in one process, which owns the open
 * workspaces, so a window can show a workspace another has open and copy
 * sessions and snippets to it. Starting the app again also opens a window.
 */
import { invoke } from '@tauri-apps/api/core'

export interface Windows {
  /** Opens another window, showing no workspace yet. */
  open(): Promise<void>
}

export function createWindows(): Windows {
  return {
    open: () => invoke('window_open')
  }
}
