import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createLlmProvider, createLmStudioProvider, DEFAULT_LMSTUDIO_URL, normaliseServerUrl, type ServerKind, type ServerSettings } from '~/services/llm'

const sdk = vi.hoisted(() => ({
  constructed: [] as Array<{ baseUrl?: string }>,
  listDownloadedModels: vi.fn(),
  model: vi.fn(),
  dispose: vi.fn(async () => {})
}))

vi.mock('@lmstudio/sdk', () => ({
  LMStudioClient: class {
    system = { listDownloadedModels: sdk.listDownloadedModels }
    llm = { model: sdk.model };
    [Symbol.asyncDispose] = sdk.dispose
    constructor(options: { baseUrl?: string }) {
      sdk.constructed.push(options)
    }
  }
}))

/** Mimics the SDK's OngoingPrediction: async-iterable fragments that also resolve to a result. */
function prediction(fragments: Array<{ content: string, reasoningType: string }>, stats: object) {
  return Object.assign(Promise.resolve({ stats }), {
    async* [Symbol.asyncIterator]() {
      yield* fragments
    }
  })
}

const fetchMock = vi.fn<typeof fetch>(async () => new Response(null))

describe('LM Studio provider', () => {
  beforeEach(() => {
    sdk.constructed.length = 0
    vi.clearAllMocks()
    vi.stubGlobal('fetch', fetchMock)
  })

  it('normalises server addresses', () => {
    expect(normaliseServerUrl('')).toBe(DEFAULT_LMSTUDIO_URL)
    expect(normaliseServerUrl(' ws://box:8080/ ')).toBe('ws://box:8080')
    expect(normaliseServerUrl('wss://box/lmstudio')).toBe('wss://box/lmstudio')
  })

  it('connects over WebSocket when given the HTTP address LM Studio shows', () => {
    expect(normaliseServerUrl('http://127.0.0.1:1234')).toBe('ws://127.0.0.1:1234')
    expect(normaliseServerUrl('HTTP://LocalHost:1234/v1/')).toBe('ws://LocalHost:1234')
    expect(normaliseServerUrl('https://box.example.com/api/v0/models?x=1')).toBe('wss://box.example.com')
    expect(normaliseServerUrl('127.0.0.1:1234')).toBe('ws://127.0.0.1:1234')
    expect(normaliseServerUrl('localhost:1234')).toBe('ws://localhost:1234')
  })

  it('connects to the WebSocket address and probes the HTTP one', async () => {
    sdk.listDownloadedModels.mockResolvedValue([])
    await createLmStudioProvider(() => 'https://box.example.com:1234/v1').listModels()
    expect(sdk.constructed).toEqual([expect.objectContaining({ baseUrl: 'wss://box.example.com:1234' })])
    expect(fetchMock).toHaveBeenCalledWith('https://box.example.com:1234/lmstudio-greeting', expect.anything())
  })

  it('lists models sorted by name, connecting to an explicit address', async () => {
    sdk.listDownloadedModels.mockResolvedValue([
      { modelKey: 'z', displayName: 'Zeta' },
      { modelKey: 'a', displayName: '' }
    ])

    const models = await createLmStudioProvider().listModels()

    expect(models).toEqual([{ label: 'a', value: 'a' }, { label: 'Zeta', value: 'z' }])
    expect(sdk.constructed).toEqual([expect.objectContaining({ baseUrl: DEFAULT_LMSTUDIO_URL })])
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:1234/lmstudio-greeting', expect.objectContaining({ mode: 'no-cors' }))
  })

  it('explains an unreachable server without touching the SDK', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))

    await expect(createLmStudioProvider(() => 'ws://nowhere:1').listModels()).rejects.toThrow('not reachable at ws://nowhere:1')
    expect(sdk.constructed).toHaveLength(0)
  })

  it('streams text and reasoning separately and returns stats', async () => {
    const respond = vi.fn(() => prediction([
      { content: '<think>', reasoningType: 'reasoningStartTag' },
      { content: 'hmm', reasoningType: 'reasoning' },
      { content: '</think>', reasoningType: 'reasoningEndTag' },
      { content: 'Hi', reasoningType: 'none' }
    ], { stopReason: 'eosFound', tokensPerSecond: 10, predictedTokensCount: 4 }))
    sdk.model.mockResolvedValue({ respond })
    const onText = vi.fn()
    const onReasoning = vi.fn()
    const signal = new AbortController().signal
    const messages = [{ role: 'user' as const, content: 'Hello' }]

    const stats = await createLmStudioProvider().generate({ model: 'qwen', messages, signal, onText, onReasoning })

    expect(sdk.model).toHaveBeenCalledWith('qwen', { signal })
    expect(respond).toHaveBeenCalledWith(messages, { signal })
    expect(onText.mock.calls).toEqual([['Hi']])
    expect(onReasoning.mock.calls).toEqual([['hmm']])
    expect(stats).toEqual({ stopReason: 'eosFound', tokensPerSecond: 10, predictedTokens: 4, timeToFirstTokenSec: undefined })
  })

  it('carries a reply on by completing the chat formatted with the model’s template', async () => {
    const respond = vi.fn()
    const complete = vi.fn(() => prediction([{ content: ' fox.', reasoningType: 'none' }], { stopReason: 'eosFound' }))
    // A ChatML-like template that closes the assistant's message and adds nothing after it.
    const applyPromptTemplate = vi.fn(async (messages: Array<{ role: string, content: string }>) =>
      messages.map(m => `<|im_start|>${m.role}\n${m.content}<|im_end|>\n`).join(''))
    sdk.model.mockResolvedValue({ respond, complete, applyPromptTemplate })
    const onText = vi.fn()
    const messages = [{ role: 'user' as const, content: 'Tell a story' }]

    await createLmStudioProvider().generate({ model: 'qwen', messages, prefill: 'Once there was a', signal: new AbortController().signal, onText })

    expect(applyPromptTemplate).toHaveBeenCalledWith([...messages, { role: 'assistant', content: expect.any(String) }], { omitBosToken: true })
    expect(complete).toHaveBeenCalledWith('<|im_start|>user\nTell a story<|im_end|>\n<|im_start|>assistant\nOnce there was a', expect.anything())
    expect(respond).not.toHaveBeenCalled()
    expect(onText.mock.calls).toEqual([[' fox.']])
  })

  describe('carrying reasoning on', () => {
    // A template like Qwen3's, which puts an empty reasoning section before the last reply.
    const applyPromptTemplate = vi.fn(async (messages: Array<{ role: string, content: string }>) =>
      messages.map(m => `<|im_start|>${m.role}\n${m.role === 'assistant' ? '<think>\n\n</think>\n\n' : ''}${m.content}<|im_end|>\n`).join(''))
    const messages = [{ role: 'user' as const, content: 'Capital?' }]

    it('puts the reasoning before the reply so far, in place of the template\'s empty one', async () => {
      const complete = vi.fn(() => prediction([{ content: ' Paris.', reasoningType: 'none' }], { stopReason: 'eosFound' }))
      sdk.model.mockResolvedValue({ complete, applyPromptTemplate })
      const onText = vi.fn()

      await createLmStudioProvider().generate({ model: 'qwen', messages, prefill: 'It is', reasoning: 'France.', signal: new AbortController().signal, onText })

      expect(complete).toHaveBeenCalledWith('<|im_start|>user\nCapital?<|im_end|>\n<|im_start|>assistant\n<think>\nFrance.\n</think>\n\nIt is', expect.not.objectContaining({ reasoningParsing: expect.anything() }))
      expect(onText.mock.calls).toEqual([[' Paris.']])
    })

    it('leaves the reasoning open and takes the rest of it out of the text, up to the closing tag', async () => {
      const complete = vi.fn(() => prediction([
        { content: ' France, so', reasoningType: 'none' },
        { content: ' Paris.</think>\n\nParis.', reasoningType: 'none' }
      ], { stopReason: 'eosFound' }))
      sdk.model.mockResolvedValue({ complete, applyPromptTemplate })
      const onText = vi.fn()
      const onReasoning = vi.fn()

      await createLmStudioProvider().generate({ model: 'qwen', messages, reasoning: 'It is in', thinking: true, signal: new AbortController().signal, onText, onReasoning })

      expect(complete).toHaveBeenCalledWith('<|im_start|>user\nCapital?<|im_end|>\n<|im_start|>assistant\n<think>\nIt is in', expect.objectContaining({ reasoningParsing: expect.objectContaining({ enabled: false }) }))
      expect(onReasoning.mock.calls.map(c => c[0]).join('')).toBe(' France, so Paris.')
      expect(onText.mock.calls.map(c => c[0]).join('')).toBe('Paris.')
    })
  })

  it('formats the chat without leaving out the start token on engines that can’t', async () => {
    const complete = vi.fn(() => prediction([], { stopReason: 'eosFound' }))
    const applyPromptTemplate = vi.fn(async (messages: Array<{ content: string }>, opts?: { omitBosToken?: boolean }) => {
      if (opts?.omitBosToken) throw new Error('llama-server /apply-template does not support omitBosToken.')
      return `[INST]${messages[0]!.content}[/INST]${messages[1]!.content}`
    })
    sdk.model.mockResolvedValue({ complete, applyPromptTemplate })

    await createLmStudioProvider().generate({ model: 'm', messages: [{ role: 'user', content: 'Hi' }], prefill: 'Hello', signal: new AbortController().signal, onText: vi.fn() })

    expect(complete).toHaveBeenCalledWith('[INST]Hi[/INST]Hello', expect.anything())
  })

  it('uses any loaded model when none is chosen', async () => {
    sdk.model.mockResolvedValue({ respond: () => prediction([], { stopReason: 'eosFound' }) })
    await createLmStudioProvider().generate({ model: '', messages: [], signal: new AbortController().signal, onText: vi.fn() })
    expect(sdk.model).toHaveBeenCalledWith()
  })

  it('reuses the client, and reconnects after a failure or an address change', async () => {
    let url = ''
    const provider = createLmStudioProvider(() => url)
    sdk.listDownloadedModels.mockResolvedValue([])

    await provider.listModels()
    await provider.listModels()
    expect(sdk.constructed).toHaveLength(1)

    sdk.listDownloadedModels.mockRejectedValueOnce(new Error('socket closed'))
    await expect(provider.listModels()).rejects.toThrow('socket closed')
    await provider.listModels()
    expect(sdk.constructed).toHaveLength(2)

    url = 'ws://other:1234'
    await provider.listModels()
    expect(sdk.constructed.at(-1)).toMatchObject({ baseUrl: 'ws://other:1234' })
    await vi.waitFor(() => expect(sdk.dispose).toHaveBeenCalledTimes(2))
  })

  it('connects once for requests made together, and lets them finish when one fails', async () => {
    const provider = createLmStudioProvider()
    let finish!: () => void
    const slow = new Promise<void>((resolve) => {
      finish = resolve
    })
    sdk.model
      .mockImplementationOnce(async () => ({ respond: () => Object.assign(slow.then(() => ({ stats: { stopReason: 'eosFound' } })), { async* [Symbol.asyncIterator]() {} }) }))
      .mockRejectedValueOnce(new Error('No model "nope"'))
    const request = (model: string) => provider.generate({ model, messages: [], signal: new AbortController().signal, onText: vi.fn() })

    const running = request('slow')
    await expect(request('nope')).rejects.toThrow('No model')
    expect(sdk.constructed).toHaveLength(1)
    expect(sdk.dispose).not.toHaveBeenCalled()

    finish()
    await expect(running).resolves.toMatchObject({ stopReason: 'eosFound' })
    await vi.waitFor(() => expect(sdk.dispose).toHaveBeenCalledTimes(1))
  })
})

describe('LLM provider', () => {
  beforeEach(() => {
    sdk.constructed.length = 0
    vi.clearAllMocks()
    vi.stubGlobal('fetch', fetchMock)
  })

  it('sends each request to the kind of server chosen at the time', async () => {
    let kind: ServerKind = 'lmstudio'
    const provider = createLlmProvider(() => ({ kind, lmStudioUrl: '', openAiUrl: 'https://api.example.com/v1/', apiKey: 'sk-test', allowRemote: true }))
    sdk.listDownloadedModels.mockResolvedValueOnce([{ modelKey: 'local', displayName: 'Local' }])
    expect(await provider.listModels()).toEqual([{ label: 'Local', value: 'local' }])

    kind = 'openai'
    fetchMock.mockResolvedValueOnce(Response.json({ data: [{ id: 'remote' }] }))
    expect(await provider.listModels()).toEqual([{ label: 'remote', value: 'remote' }])
    expect(fetchMock).toHaveBeenLastCalledWith('https://api.example.com/v1/models', expect.objectContaining({ headers: { Authorization: 'Bearer sk-test' } }))
    expect(sdk.listDownloadedModels).toHaveBeenCalledTimes(1)
  })

  it('only reaches servers on this computer unless remote ones are allowed', async () => {
    const settings: ServerSettings = { kind: 'openai', lmStudioUrl: 'ws://192.168.1.5:1234', openAiUrl: 'https://api.example.com/v1', apiKey: '', allowRemote: false }
    const provider = createLlmProvider(() => settings)
    const signal = new AbortController().signal

    await expect(provider.listModels()).rejects.toThrow('https://api.example.com/v1 isn\'t on this computer. Turn on "Allow remote servers"')
    await expect(provider.generate({ model: 'm', messages: [], signal, onText: vi.fn() })).rejects.toThrow('isn\'t on this computer')
    await expect(provider.embed('e', ['a'])).rejects.toThrow('isn\'t on this computer')
    settings.kind = 'lmstudio'
    await expect(provider.listModels()).rejects.toThrow('ws://192.168.1.5:1234 isn\'t on this computer')
    settings.lmStudioUrl = 'http://192.168.1.5:1234/v1'
    await expect(provider.listModels()).rejects.toThrow('ws://192.168.1.5:1234 isn\'t on this computer')
    expect(fetchMock).not.toHaveBeenCalled()

    for (const url of ['', 'localhost:1234']) {
      settings.lmStudioUrl = url
      sdk.listDownloadedModels.mockResolvedValueOnce([])
      await expect(provider.listModels()).resolves.toEqual([])
    }

    settings.kind = 'openai'
    settings.allowRemote = true
    fetchMock.mockResolvedValueOnce(Response.json({ data: [] }))
    await expect(provider.listModels()).resolves.toEqual([])
  })
})
