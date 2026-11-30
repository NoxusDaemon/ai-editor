import ConfirmModal from '~/components/ConfirmModal.vue'
import PasswordModal from '~/components/PasswordModal.vue'
import PromptModal from '~/components/PromptModal.vue'
import { createClipboard } from '~/services/clipboard'
import { provideServices } from '~/services/container'
import { createFileSystem } from '~/services/files'
import { createLlmProvider } from '~/services/llm'
import { appFetch } from '~/services/localHttp'
import { normaliseOpenAiUrl } from '~/services/openai'
import { createTauriVault } from '~/services/vault'
import { createWindows } from '~/services/windows'

const NOTICE_ICONS = {
  success: 'i-lucide-circle-check',
  error: 'i-lucide-circle-alert',
  warning: 'i-lucide-triangle-alert',
  info: 'i-lucide-info'
} as const

/** Wires the real implementations into the service registry the stores use. */
export default defineNuxtPlugin(() => {
  const toast = useToast()
  const overlay = useOverlay()
  const settings = useSettingsStore()
  const passwordModal = overlay.create(PasswordModal)
  const confirmModal = overlay.create(ConfirmModal)
  const promptModal = overlay.create(PromptModal)

  provideServices({
    vault: createTauriVault(),
    files: createFileSystem(),
    llm: createLlmProvider(() => {
      const openAiUrl = normaliseOpenAiUrl(settings.openAiUrl)
      return {
        kind: settings.serverKind,
        lmStudioUrl: settings.lmStudioUrl,
        openAiUrl,
        // Only the key entered for this address.
        apiKey: useVaultStore().apiKeys[openAiUrl] ?? '',
        allowRemote: settings.allowRemote
      }
    }, appFetch),
    dialogs: {
      askPassword: async request => (await passwordModal.open(request).result) ?? null,
      confirm: async request => (await confirmModal.open(request).result) ?? false,
      prompt: async ({ signal, ...request }) => {
        if (signal?.aborted) return null
        const opened = promptModal.open(request)
        const close = () => promptModal.close(null)
        signal?.addEventListener('abort', close, { once: true })
        try {
          return (await opened.result) ?? null
        } finally {
          signal?.removeEventListener('abort', close)
        }
      },
      notify: ({ color = 'info', ...notice }) => toast.add({ ...notice, color, icon: NOTICE_ICONS[color] })
    },
    clipboard: createClipboard(),
    page: {
      reload: async () => {
        // A reload doesn't wait for the usual short delay before writing.
        await useVaultStore().flush()
        window.location.reload()
      }
    },
    windows: createWindows()
  })
})
