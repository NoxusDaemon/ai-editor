import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createOpenAiProvider, EMBED_BATCH_SIZE, normaliseOpenAiUrl } from '~/services/openai'

const fetchMock = vi.fn<typeof fetch>()

const URL_ = 'https://api.example.com/v1'
const provider = (url = URL_, apiKey = 'sk-test') => createOpenAiProvider(() => ({ url, apiKey }))

/** A streamed reply: each event as a server-sent event, the stream cut into `pieces` of this many characters. */
function stream(events: Array<object | string>, { pieces = 0, signal }: { pieces?: number, signal?: AbortSignal } = {}) {
  const text = events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('')
  const chunks = pieces ? text.match(new RegExp(`[\\s\\S]{1,${pieces}}`, 'g'))! : [text]
  const encoder = new TextEncoder()
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      // A stream that is stopped part-way fails like fetch's do when aborted.
      if (signal) signal.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')))
      else controller.close()
    }
  }), { headers: { 'Content-Type': 'text/event-stream' } })
}

const delta = (fields: object) => ({ choices: [{ index: 0, delta: fields, finish_reason: null }] })

/** What the `n`th request (from 0) sent: its URL, headers and parsed body. */
function sent(n = 0) {
  const [url, init] = fetchMock.mock.calls[n]!
  return { url: String(url), headers: init?.headers as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined }
}

const generate = (overrides: Partial<Parameters<ReturnType<typeof provider>['generate']>[0]> = {}) => {
  const onText = vi.fn()
  const onReasoning = vi.fn()
  const result = provider().generate({ model: 'm', messages: [{ role: 'user', content: 'Hi' }], signal: new AbortController().signal, onText, onReasoning, ...overrides })
  return { result, onText, onReasoning, text: () => onText.mock.calls.map(c => c[0]).join(''), reasoning: () => onReasoning.mock.calls.map(c => c[0]).join('') }
}

describe('OpenAI-compatible provider', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  it('normalises API addresses, including a pasted endpoint', () => {
    expect(normaliseOpenAiUrl(' https://api.example.com/v1/ ')).toBe(URL_)
    expect(normaliseOpenAiUrl('http://127.0.0.1:11434/v1/chat/completions')).toBe('http://127.0.0.1:11434/v1')
    expect(normaliseOpenAiUrl('  ')).toBe('')
  })

  it('sends requests through the fetch it is given', async () => {
    const fetcher = vi.fn(async () => Response.json({ data: [{ id: 'm' }] }))
    expect(await createOpenAiProvider(() => ({ url: 'http://127.0.0.1:8080/v1', apiKey: '' }), fetcher).listModels()).toEqual([{ label: 'm', value: 'm' }])
    expect(fetcher).toHaveBeenCalledWith('http://127.0.0.1:8080/v1/models', expect.objectContaining({ method: 'GET' }))
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('lists chat and embedding models apart, by name, sending the API key', async () => {
    fetchMock.mockImplementation(async () => Response.json({
      object: 'list',
      data: [
        { id: 'zeta-chat' },
        { id: 'org/alpha', name: 'Org: Alpha' },
        { id: 'text-embedding-3-small' },
        { id: 'bge-m3', type: 'embeddings' },
        { name: 'no id' }
      ]
    }))

    expect(await provider().listModels()).toEqual([{ label: 'Org: Alpha', value: 'org/alpha' }, { label: 'zeta-chat', value: 'zeta-chat' }])
    expect(await provider().listModels('embedding')).toEqual([{ label: 'bge-m3', value: 'bge-m3' }, { label: 'text-embedding-3-small', value: 'text-embedding-3-small' }])
    expect(sent()).toMatchObject({ url: `${URL_}/models`, headers: { Authorization: 'Bearer sk-test' } })
  })

  it('sends no key when none is set', async () => {
    fetchMock.mockResolvedValue(Response.json({ data: [] }))
    await provider(URL_, '').listModels()
    expect(sent().headers).not.toHaveProperty('Authorization')
  })

  it('explains a missing address, an unreachable server and an error answer', async () => {
    await expect(provider('').listModels()).rejects.toThrow('Enter the address')
    expect(fetchMock).not.toHaveBeenCalled()

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(provider().listModels()).rejects.toThrow(`The server at ${URL_} is not reachable. Check the address in Settings, and that the server accepts requests from other apps (CORS).`)
    // The app sends requests to this computer itself: CORS doesn't apply, and it says what went wrong.
    fetchMock.mockRejectedValueOnce(new TypeError('nothing is accepting connections on that port'))
    await expect(provider('http://127.0.0.1:8080/v1').listModels()).rejects.toThrow('The server at http://127.0.0.1:8080/v1 is not reachable: nothing is accepting connections on that port. Check the address in Settings, and that the server is running.')

    fetchMock.mockResolvedValueOnce(Response.json({ error: { message: 'Incorrect API key provided.' } }, { status: 401, statusText: 'Unauthorized' }))
    await expect(provider().listModels()).rejects.toThrow('The server answered 401 Unauthorized: Incorrect API key provided. Check the API key in Settings.')

    fetchMock.mockResolvedValueOnce(new Response('<html>Not found</html>', { status: 404 }))
    await expect(provider().listModels()).rejects.toThrow('it usually ends in /v1')

    fetchMock.mockResolvedValueOnce(new Response('<html>a web page</html>'))
    await expect(provider().listModels()).rejects.toThrow('model list wasn\'t understood')
  })

  it('streams text and reasoning, and reports stats from the usage', async () => {
    fetchMock.mockResolvedValue(stream([
      delta({ role: 'assistant', content: '' }),
      delta({ reasoning_content: 'Thinking' }),
      delta({ reasoning: ' more' }),
      delta({ content: 'Hel' }),
      delta({ content: 'lo' }),
      { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] },
      { choices: [], usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 } },
      '[DONE]'
    ], { pieces: 7 }))

    const { result, text, reasoning } = generate({ temperature: 0.2, maxTokens: 50 })
    const stats = await result

    expect(text()).toBe('Hello')
    expect(reasoning()).toBe('Thinking more')
    expect(stats).toMatchObject({ stopReason: 'maxPredictedTokensReached', predictedTokens: 4 })
    expect(stats.timeToFirstTokenSec).toBeGreaterThanOrEqual(0)
    expect(sent()).toMatchObject({
      url: `${URL_}/chat/completions`,
      headers: { 'Authorization': 'Bearer sk-test', 'Content-Type': 'application/json' },
      body: { model: 'm', messages: [{ role: 'user', content: 'Hi' }], stream: true, stream_options: { include_usage: true }, temperature: 0.2, max_tokens: 50 }
    })
  })

  it('takes inline <think> reasoning out of the reply', async () => {
    fetchMock.mockResolvedValue(stream([delta({ content: '<think>\nhmm' }), delta({ content: '</think>\n\n' }), delta({ content: 'Sure.' }), { choices: [{ delta: {}, finish_reason: 'stop' }] }]))
    const { result, text, reasoning } = generate()
    expect(await result).toMatchObject({ stopReason: 'eosFound' })
    expect(text()).toBe('Sure.')
    expect(reasoning()).toBe('\nhmm')
  })

  it('asks for structured output with the JSON schema', async () => {
    fetchMock.mockResolvedValue(stream([delta({ content: '{}' })]))
    const schema = { type: 'object', properties: { a: { type: 'string' } } }
    await generate({ jsonSchema: schema }).result
    expect(sent().body.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'reply', schema } })
  })

  it('leaves out a field the server rejects, from then on', async () => {
    const generator = provider()
    fetchMock
      .mockResolvedValueOnce(Response.json({ error: { message: 'Unrecognized request argument supplied: stream_options' } }, { status: 400 }))
      .mockImplementation(async () => stream([delta({ content: 'ok' })]))
    const request = () => generator.generate({ model: 'm', messages: [], signal: new AbortController().signal, onText: vi.fn() })

    await request()
    expect(sent(0).body).toHaveProperty('stream_options')
    expect(sent(1).body).not.toHaveProperty('stream_options')

    await request()
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(sent(2).body).not.toHaveProperty('stream_options')
  })

  it('does not retry other errors', async () => {
    fetchMock.mockResolvedValue(Response.json({ error: 'model "nope" not found' }, { status: 404 }))
    await expect(generate().result).rejects.toThrow('The server answered 404: model "nope" not found.')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('carries a reply on by sending it last, as the assistant\'s', async () => {
    fetchMock.mockResolvedValue(stream([delta({ content: '<think> fox' })]))
    const { result, text } = generate({ prefill: 'Once there was a' })
    await result
    expect(sent().body.messages).toEqual([{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Once there was a' }])
    // Already past any reasoning: the text is the reply's.
    expect(text()).toBe('<think> fox')
  })

  it('sends the reasoning a carried-on reply starts with, in tags before it', async () => {
    fetchMock.mockResolvedValue(stream([delta({ content: ' fox.' })]))
    const { result, text } = generate({ prefill: 'Once there was a', reasoning: '\nA story about a fox.\n' })
    await result
    expect(sent().body.messages.at(-1)).toEqual({ role: 'assistant', content: '<think>\nA story about a fox.\n</think>\n\nOnce there was a' })
    expect(text()).toBe(' fox.')
  })

  it('carries reasoning on, with the tag left open, then replies after the closing tag', async () => {
    fetchMock.mockResolvedValue(stream([delta({ content: ' a fox, I think.</th' }), delta({ content: 'ink>\n\nA fox.' })]))
    const { result, text, reasoning } = generate({ reasoning: 'It is', thinking: true })
    await result
    expect(sent().body.messages.at(-1)).toEqual({ role: 'assistant', content: '<think>\nIt is' })
    expect([reasoning(), text()]).toEqual([' a fox, I think.', 'A fox.'])
  })

  it('takes reasoning sent in its own field while carrying it on', async () => {
    fetchMock.mockResolvedValue(stream([delta({ reasoning_content: ' more' }), delta({ content: 'Done.' })]))
    const { result, text, reasoning } = generate({ reasoning: 'Some', thinking: true })
    await result
    // A server that splits the reasoning out itself sends the reply apart from it, so all the text is the reply's.
    expect([reasoning(), text()]).toEqual([' more', 'Done.'])
  })

  it('names no model when none is chosen, so the server uses the one it has loaded', async () => {
    fetchMock.mockResolvedValue(stream([delta({ content: 'Hi' })]))
    const { result, text } = generate({ model: '' })
    await result
    expect(text()).toBe('Hi')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sent().body).not.toHaveProperty('model')
  })

  it('uses the first model listed with a server that requires one, and remembers that it does', async () => {
    const generator = provider()
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/models')) return Response.json({ data: [{ id: 'zeta' }, { id: 'alpha' }, { id: 'nomic-embed-text' }] })
      return 'model' in JSON.parse(String(init!.body))
        ? stream([delta({ content: 'Hi' })])
        : Response.json({ error: { message: 'you must provide a model parameter' } }, { status: 400 })
    })
    const request = () => generator.generate({ model: '', messages: [], signal: new AbortController().signal, onText: vi.fn() })

    await request()
    await request()
    expect(fetchMock.mock.calls.map(([input]) => String(input).slice(URL_.length))).toEqual(['/chat/completions', '/models', '/chat/completions', '/chat/completions'])
    expect(sent(2).body.model).toBe('alpha')
    expect(sent(3).body.model).toBe('alpha')
  })

  it('doesn\'t load a model of its own choosing when the server has none loaded', async () => {
    // LM Studio's answer when no model is named and none is loaded.
    fetchMock.mockResolvedValue(Response.json({ error: 'No models loaded. Please load a model in the developer page or use the \'lms load\' command.' }, { status: 400, statusText: 'Bad Request' }))
    await expect(generate({ model: '' }).result).rejects.toThrow('The server answered 400 Bad Request: No models loaded. Please load a model')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps what came before Stop, and reports the stop', async () => {
    const controller = new AbortController()
    fetchMock.mockImplementation(async (_input, init) => stream([delta({ content: 'Partial' })], { signal: init!.signal! }))
    const { result, text } = generate({ signal: controller.signal })
    await vi.waitFor(() => expect(text()).toBe('Partial'))

    controller.abort()
    expect(await result).toMatchObject({ stopReason: 'userStopped' })
  })

  it('fails on an error sent mid-stream', async () => {
    fetchMock.mockResolvedValue(stream([delta({ content: 'Par' }), { error: { message: 'Model crashed' } }]))
    await expect(generate().result).rejects.toThrow('The server stopped with an error: Model crashed')
  })

  it('embeds texts in batches, in order', async () => {
    fetchMock.mockImplementation(async (_input, init) => {
      const { input } = JSON.parse(String(init!.body)) as { input: string[] }
      // Servers may answer out of order; the index says which text each vector is for.
      return Response.json({ data: input.map((text, index) => ({ index, embedding: [Number(text)] })).reverse() })
    })
    const texts = Array.from({ length: EMBED_BATCH_SIZE + 6 }, (_, i) => String(i))

    const vectors = await provider().embed('embedder', texts)

    expect(vectors).toEqual(texts.map(text => [Number(text)]))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(sent(1)).toMatchObject({ url: `${URL_}/embeddings`, body: { model: 'embedder', input: texts.slice(EMBED_BATCH_SIZE) } })
    expect(await provider().embed('embedder', [])).toEqual([])
  })

  it('explains embeddings the server didn\'t give', async () => {
    fetchMock.mockResolvedValue(Response.json({ data: [] }))
    await expect(provider().embed('chat-model', ['a'])).rejects.toThrow('Is chat-model an embedding model?')
    await expect(provider().embed('', ['a'])).rejects.toThrow('Choose an embedding model.')
  })
})
