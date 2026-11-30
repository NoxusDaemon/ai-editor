/**
 * Service registry. Stores reach side effects (the workspace database, files, LLM, dialogs, toasts, clipboard, reloading the page,
 * opening windows) through these interfaces, so tests can swap in fakes with `provideServices`.
 */
import type { Clipboard } from './clipboard'
import type { FileSystem } from './files'
import type { LlmProvider } from './llm'
import type { Vault } from './vault'
import type { Windows } from './windows'

export interface PasswordRequest {
  title: string
  description?: string
  submitLabel?: string
  /** Ask twice and require both entries to match (for setting a new password). */
  confirm?: boolean
  /** Shortest password accepted (for setting a new password). */
  minLength?: number
  /** Return `false` to show "incorrect password" and keep the dialog open. */
  verify?: (password: string) => Promise<boolean>
}

export interface ConfirmRequest {
  title: string
  description?: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
}

/** A question for the person running a flow (Ask nodes). */
export interface PromptRequest {
  title: string
  description?: string
  submitLabel?: string
  /** Closes the question (answering `null`) when aborted, e.g. when the run stops. */
  signal?: AbortSignal
}

export interface Notice {
  title: string
  description?: string
  color?: 'success' | 'error' | 'warning' | 'info'
}

export interface Dialogs {
  askPassword(request: PasswordRequest): Promise<string | null>
  confirm(request: ConfirmRequest): Promise<boolean>
  /** The answer, or `null` if the person declined. */
  prompt(request: PromptRequest): Promise<string | null>
  notify(notice: Notice): void
}

/** The page loaded in the app's window. */
export interface Page {
  /** Loads the page again, after writing the workspace's last changes. The open workspace stays open. */
  reload(): Promise<void>
}

export interface Services {
  vault: Vault
  files: FileSystem
  llm: LlmProvider
  dialogs: Dialogs
  clipboard: Clipboard
  page: Page
  windows: Windows
}

let services: Services | undefined

export function provideServices(value: Services): void {
  services = value
}

export function useServices(): Services {
  if (!services) throw new Error('Services have not been provided yet.')
  return services
}

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)
