/**
 * Which servers count as on this computer, for the "Allow remote servers"
 * setting: the same hosts in the app's own check and in the window's security
 * policy. CSP can't name IPv6 addresses, so `[::1]` isn't one of them.
 * Pure functions only — no Vue, no I/O.
 */

const LOCAL_HOSTS = ['localhost', '*.localhost', '127.0.0.1']
const SCHEMES = ['http', 'https', 'ws', 'wss']
/** What the app itself connects to: its own origin and Tauri's IPC (`ipc:` on macOS and Linux, `ipc.localhost` on Windows). */
const APP_SOURCES = ['\'self\'', 'ipc:']

/** Whether `url` points at this computer. Anything that isn't a URL doesn't. */
export function isLocalAddress(url: string): boolean {
  let host: string
  try {
    host = new URL(url).hostname
  } catch {
    return false
  }
  return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1'
}

/**
 * Whether the app sends requests to `url` itself, from its Rust side, rather
 * than the window: plain HTTP on this computer. Servers there needn't allow
 * other origins (CORS).
 */
export function isLocalHttp(url: string): boolean {
  return isLocalAddress(url) && new URL(url).protocol === 'http:'
}

/** A Content Security Policy that only lets the window connect to the app itself and this computer. */
export function localOnlyPolicy(): string {
  const local = SCHEMES.flatMap(scheme => LOCAL_HOSTS.map(host => `${scheme}://${host}:*`))
  return `connect-src ${[...APP_SOURCES, ...local].join(' ')}`
}
