import { localOnlyPolicy } from '~/lib/network'

const MARKER = 'data-local-only'

/**
 * While remote servers aren't allowed, the window's own security policy only
 * lets the page connect to the app and this computer, on top of the app's check
 * (`services/llm.ts`). The policy in `tauri.conf.json` allows any address so
 * that remote servers can be allowed at all; this adds a stricter one, and the
 * browser enforces both. A policy can't be lifted once added, so allowing
 * remote servers reloads the page (`setAllowRemote` in the settings store).
 */
export default defineNuxtPlugin(() => {
  const settings = useSettingsStore()
  watch(() => settings.allowRemote, (allow) => {
    if (allow || document.head.querySelector(`meta[${MARKER}]`)) return
    const meta = document.createElement('meta')
    meta.httpEquiv = 'Content-Security-Policy'
    meta.content = localOnlyPolicy()
    meta.setAttribute(MARKER, '')
    document.head.append(meta)
  }, { immediate: true })
})
