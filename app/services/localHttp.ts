/**
 * HTTP requests the app sends itself, through the `local_http_*` commands
 * (`src-tauri/src/local_http.rs`), instead of the window. Model servers on
 * this computer often don't allow other origins (CORS), which the window's
 * `fetch` needs; the commands only reach plain HTTP on this computer, and
 * only OpenAI-compatible endpoints.
 */
import { Channel, invoke } from '@tauri-apps/api/core'
import { isLocalHttp } from '~/lib/network'

/** The part of `fetch` the model providers use. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>

type LocalHttpEvent
  = | { type: 'head', status: number, statusText: string, headers: Array<[string, string]> }
    | { type: 'end' }
    | { type: 'error', message: string }

/** Statuses whose responses have no body (the Response constructor refuses one). */
const NO_BODY = new Set([101, 103, 204, 205, 304])

/**
 * `fetch` through the app, with the same contract: it resolves once the head
 * arrives, streams the body, fails with a TypeError when the server can't be
 * reached, and stops (closing the connection) when `init.signal` aborts or
 * the body is cancelled.
 */
export const localFetch: Fetch = async (url, init) => {
  const signal = init.signal ?? undefined
  signal?.throwIfAborted()
  const request = {
    url,
    method: init.method ?? 'GET',
    headers: [...new Headers(init.headers).entries()],
    body: typeof init.body === 'string' ? init.body : null
  }

  return new Promise<Response>((resolve, reject) => {
    let id: number | undefined
    let finished = false
    let body!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        body = controller
      },
      cancel: () => stop()
    })

    function finish() {
      finished = true
      signal?.removeEventListener('abort', abort)
    }
    function stop() {
      if (finished) return
      finish()
      if (id !== undefined) void invoke('local_http_cancel', { id }).catch(() => {})
    }
    function fail(error: unknown) {
      // Before the head this rejects the request; after it, reading the body fails.
      reject(error)
      try {
        body.error(error)
      } catch {
        // Already closed.
      }
    }
    function abort() {
      fail(signal!.reason)
      stop()
    }

    const channel = new Channel<ArrayBuffer | LocalHttpEvent>((message) => {
      if (finished) return
      if (message instanceof ArrayBuffer) {
        body.enqueue(new Uint8Array(message))
      } else if (message.type === 'head') {
        resolve(new Response(NO_BODY.has(message.status) ? null : stream, {
          status: message.status,
          statusText: message.statusText,
          headers: message.headers
        }))
      } else if (message.type === 'end') {
        finish()
        body.close()
      } else {
        finish()
        fail(new TypeError(message.message))
      }
    })

    signal?.addEventListener('abort', abort, { once: true })
    invoke<number>('local_http_send', { request, onEvent: channel }).then((started) => {
      id = started
      // Stopped while starting (cancelling one that ended does nothing).
      if (finished) void invoke('local_http_cancel', { id }).catch(() => {})
    }, (error: unknown) => {
      // Refused before it was sent (not an address the app sends to).
      finish()
      fail(new TypeError(String(error)))
    })
  })
}

/** Sends requests to plain-HTTP servers on this computer through the app, and others through the window. */
export const appFetch: Fetch = async (url, init) => isLocalHttp(url) ? localFetch(url, init) : fetch(url, init)
