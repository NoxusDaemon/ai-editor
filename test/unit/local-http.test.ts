import { beforeEach, describe, expect, it, vi } from 'vitest'
import { appFetch, localFetch } from '~/services/localHttp'

type Message = ArrayBuffer | { type: string, [key: string]: unknown }

const tauri = vi.hoisted(() => ({
  channels: [] as Array<(message: Message) => void>,
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>()
}))

vi.mock('@tauri-apps/api/core', () => ({
  Channel: class {
    onmessage: (message: Message) => void
    constructor(onmessage: (message: Message) => void) {
      this.onmessage = onmessage
      tauri.channels.push(onmessage)
    }
  },
  invoke: tauri.invoke
}))

const fetchMock = vi.fn<typeof fetch>()
const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer
/** Sends what the Rust side would through the last request's channel. */
const send = (...messages: Message[]) => messages.forEach(message => tauri.channels.at(-1)!(message))
const head = (status = 200) => ({ type: 'head', status, statusText: 'OK', headers: [['content-type', 'text/event-stream']] })
const cancels = () => tauri.invoke.mock.calls.filter(([command]) => command === 'local_http_cancel')

describe('requests sent by the app', () => {
  beforeEach(() => {
    tauri.channels.length = 0
    tauri.invoke.mockReset()
    tauri.invoke.mockImplementation(async command => command === 'local_http_send' ? 7 : undefined)
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  it('sends plain HTTP to this computer through the app, and everything else through the window', async () => {
    fetchMock.mockResolvedValue(new Response('window'))
    for (const url of ['https://localhost:8443/v1/models', 'http://192.168.1.5:8000/v1/models', 'https://api.example.com/v1/models']) {
      await appFetch(url, {})
    }
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(tauri.invoke).not.toHaveBeenCalled()

    const response = appFetch('http://127.0.0.1:8080/v1/models', {})
    await vi.waitFor(() => expect(tauri.channels).toHaveLength(1))
    send(head(), bytes('{"data":[]}'), { type: 'end' })
    expect(await (await response).json()).toEqual({ data: [] })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('streams the response as it arrives, like fetch', async () => {
    const pending = localFetch('http://127.0.0.1:8080/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer sk-test' },
      body: '{"stream":true}'
    })
    expect(tauri.invoke).toHaveBeenCalledWith('local_http_send', {
      request: {
        url: 'http://127.0.0.1:8080/v1/chat/completions',
        method: 'POST',
        headers: [['authorization', 'Bearer sk-test'], ['content-type', 'application/json']],
        body: '{"stream":true}'
      },
      onEvent: expect.anything()
    })

    send(head())
    const response = await pending
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    send(bytes('data: {"a":1}\n\n'))
    expect(decoder.decode((await reader.read()).value)).toBe('data: {"a":1}\n\n')
    send(bytes('data: [DONE]\n\n'), { type: 'end' })
    expect(decoder.decode((await reader.read()).value)).toBe('data: [DONE]\n\n')
    expect((await reader.read()).done).toBe(true)
    expect(cancels()).toHaveLength(0)
  })

  it('passes on error statuses with their body', async () => {
    const pending = localFetch('http://localhost:8080/v1/models', {})
    send(head(401), bytes('{"error":"bad key"}'), { type: 'end' })
    const response = await pending
    expect(response.ok).toBe(false)
    expect(await response.text()).toBe('{"error":"bad key"}')
  })

  it('fails like fetch when the server can\'t be reached, or the app won\'t send the request', async () => {
    const pending = localFetch('http://localhost:8080/v1/models', {})
    send({ type: 'error', message: 'nothing is accepting connections on that port' })
    await expect(pending).rejects.toThrow(new TypeError('nothing is accepting connections on that port'))

    tauri.invoke.mockRejectedValueOnce('http://localhost:8080/v1/admin isn\'t an OpenAI-compatible model list, chat or embeddings address.')
    await expect(localFetch('http://localhost:8080/v1/admin', {})).rejects.toThrow(TypeError)
  })

  it('stops the request when aborted, before or after the response starts', async () => {
    const early = new AbortController()
    const waiting = localFetch('http://localhost:8080/v1/chat/completions', { signal: early.signal })
    await vi.waitFor(() => expect(tauri.invoke).toHaveBeenCalledTimes(1))
    early.abort()
    await expect(waiting).rejects.toThrow(expect.objectContaining({ name: 'AbortError' }))
    await vi.waitFor(() => expect(cancels()).toEqual([['local_http_cancel', { id: 7 }]]))

    const late = new AbortController()
    const streaming = localFetch('http://localhost:8080/v1/chat/completions', { signal: late.signal })
    send(head())
    const reader = (await streaming).body!.getReader()
    late.abort()
    await expect(reader.read()).rejects.toThrow(expect.objectContaining({ name: 'AbortError' }))
    expect(cancels()).toHaveLength(2)

    await expect(localFetch('http://localhost:8080/v1/models', { signal: AbortSignal.abort() })).rejects.toThrow(expect.objectContaining({ name: 'AbortError' }))
  })

  it('stops the request when its body is cancelled', async () => {
    const pending = localFetch('http://localhost:8080/v1/chat/completions', {})
    send(head())
    await (await pending).body!.cancel()
    expect(cancels()).toEqual([['local_http_cancel', { id: 7 }]])
  })

  it('makes a response without a body for statuses that have none', async () => {
    const pending = localFetch('http://localhost:8080/v1/models', {})
    send(head(204), { type: 'end' })
    expect((await pending).body).toBeNull()
  })
})
