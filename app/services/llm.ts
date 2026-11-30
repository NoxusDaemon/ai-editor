/**
 * LLM access, from one of two kinds of server chosen in Settings: LM Studio
 * through its own SDK, or any server with an OpenAI-compatible API (`openai.ts`).
 *
 * LM Studio's SDK is loaded lazily (it is large) and a single client is shared
 * across the app; it is replaced if the server URL changes or a request fails.
 * Several requests can run at once (parallel flow branches), so a replaced
 * client is only closed once nothing uses it.
 */
import type { LMStudioClient } from '@lmstudio/sdk'
import type { ChatMessage, GenerateStats } from '~/lib/blocks'
import { isLocalAddress } from '~/lib/network'
import { createThinkSplitter, dropEmptyThink, thinkPrefill } from '~/lib/think'
import type { Fetch } from './localHttp'
import { createOpenAiProvider, normaliseOpenAiUrl } from './openai'

export type { GenerateStats }

export interface ModelOption {
  label: string
  value: string
}

export interface GenerateRequest {
  /** Model key; empty uses whichever model LM Studio has loaded, or an OpenAI-compatible server's default (the first it lists if it requires a name). */
  model: string
  messages: ChatMessage[]
  signal: AbortSignal
  onText: (delta: string) => void
  onReasoning?: (delta: string) => void
  temperature?: number
  maxTokens?: number
  /** Constrains the reply to JSON matching this schema, where the model supports it. */
  jsonSchema?: object
  /** The reply so far: the model carries on from it instead of starting a new message. Only new text is streamed. */
  prefill?: string
  /**
   * The reasoning the reply so far starts with, sent in `<think>` tags before
   * `prefill`: the model carries on from both. With `thinking` it ends part-way,
   * and the model carries the reasoning on (streamed to `onReasoning`) before it
   * replies. Only new reasoning is streamed.
   */
  reasoning?: string
  thinking?: boolean
}

export type ModelKind = 'llm' | 'embedding'

export interface LlmProvider {
  listModels(kind?: ModelKind): Promise<ModelOption[]>
  generate(request: GenerateRequest): Promise<GenerateStats>
  /** One vector per text, in order. */
  embed(model: string, texts: string[], signal?: AbortSignal): Promise<number[][]>
}

/** Which kind of server replies come from. */
export type ServerKind = 'lmstudio' | 'openai'

export interface ServerSettings {
  kind: ServerKind
  /** LM Studio's WebSocket URL; empty for the default. */
  lmStudioUrl: string
  /** The OpenAI-compatible API's base URL. */
  openAiUrl: string
  /** The OpenAI-compatible server's API key; empty sends none. */
  apiKey: string
  /** Servers on other computers may be used, not just this one. */
  allowRemote: boolean
}

/** The chosen server's address, normalised. Empty if an OpenAI-compatible API has none yet. */
export function serverAddress(settings: Pick<ServerSettings, 'kind' | 'lmStudioUrl' | 'openAiUrl'>): string {
  return settings.kind === 'openai' ? normaliseOpenAiUrl(settings.openAiUrl) : normaliseServerUrl(settings.lmStudioUrl)
}

/**
 * Sends each request to the kind of server chosen at the time, unless it is
 * on another computer and remote servers aren't allowed. (The window's
 * security policy blocks those connections too; see `plugins/connections.ts`.)
 */
export function createLlmProvider(getSettings: () => ServerSettings, fetcher?: Fetch): LlmProvider {
  const lmStudio = createLmStudioProvider(() => getSettings().lmStudioUrl)
  const openAi = createOpenAiProvider(() => {
    const { openAiUrl, apiKey } = getSettings()
    return { url: openAiUrl, apiKey }
  }, fetcher)
  function current(): LlmProvider {
    const settings = getSettings()
    const address = serverAddress(settings)
    if (!settings.allowRemote && address && !isLocalAddress(address)) {
      throw new Error(`${address} isn't on this computer. Turn on "Allow remote servers" in Settings to use it.`)
    }
    return settings.kind === 'openai' ? openAi : lmStudio
  }
  return {
    listModels: async kind => current().listModels(kind),
    generate: async request => current().generate(request),
    embed: async (model, texts, signal) => current().embed(model, texts, signal)
  }
}

export const DEFAULT_LMSTUDIO_URL = 'ws://127.0.0.1:1234'
const PROBE_TIMEOUT_MS = 3000

// The SDK logs every failed connection attempt; errors are surfaced in the UI instead.
const quietLogger = {
  info: () => {},
  debug: () => {},
  warn: (...messages: unknown[]) => console.warn('[LM Studio]', ...messages),
  error: (...messages: unknown[]) => console.debug('[LM Studio]', ...messages)
}

/**
 * LM Studio's WebSocket address, which is what the SDK takes. LM Studio shows
 * its HTTP address (people often add the OpenAI API's `/v1`): the WebSocket
 * one is on the same host and port, so `http(s)://host:port/...` becomes
 * `ws(s)://host:port`. An address without a scheme is taken as `ws://`.
 */
export function normaliseServerUrl(url: string): string {
  const address = url.trim().replace(/\/+$/, '')
  if (!address) return DEFAULT_LMSTUDIO_URL
  const http = /^http(s?):\/\/([^/?#]+)/i.exec(address)
  if (http) return `ws${http[1]!.toLowerCase()}://${http[2]}`
  return /^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address : `ws://${address}`
}

/**
 * Checks the server answers before handing it to the SDK. In the webview the SDK
 * neither awaits its own probe nor handles WebSocket errors safely, so an
 * unreachable server would otherwise surface as uncaught exceptions.
 * `no-cors` keeps this a pure reachability check.
 */
async function assertReachable(url: string) {
  try {
    await fetch(`${url.replace(/^ws/, 'http')}/lmstudio-greeting`, {
      mode: 'no-cors',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    })
  } catch {
    throw new Error(`LM Studio is not reachable at ${url}. Start its local server (\`lms server start --cors\`) or change the address in Settings.`)
  }
}

interface Connection {
  url: string
  /** Shared by requests made while it connects, so there is only ever one. */
  client: Promise<LMStudioClient>
  /** Requests using it right now. */
  users: number
  /** Replaced by a newer connection; closed when its last request is done. */
  retired: boolean
}

type LoadedModel = Awaited<ReturnType<LMStudioClient['llm']['model']>>

/** Stands in for the reply so far while the chat is formatted. */
const CONTINUE_MARKER = 'AIEDITORCONTINUEHERE'

/**
 * The chat formatted with the model's own prompt template, ending part-way
 * through the assistant's reply: its reasoning in `<think>` tags, if any, then
 * the reply so far. A raw completion from there carries the reply on, where a
 * chat request would start a new message.
 */
async function continuationPrompt(llm: LoadedModel, messages: ChatMessage[], { prefill = '', reasoning = '', thinking = false }: Pick<GenerateRequest, 'prefill' | 'reasoning' | 'thinking'>): Promise<string> {
  const chat = [...messages, { role: 'assistant' as const, content: CONTINUE_MARKER }]
  // The completion adds its own start-of-text token. Some engines (llama-server) can't leave it out, and don't add it here anyway.
  const formatted = await llm.applyPromptTemplate(chat, { omitBosToken: true }).catch(() => llm.applyPromptTemplate(chat))
  // The template may close the assistant's message or add more after it: everything from the marker on goes.
  const at = formatted.lastIndexOf(CONTINUE_MARKER)
  if (at === -1) throw new Error('This model’s prompt template can’t carry on a reply. Use Regenerate instead.')
  const head = formatted.slice(0, at)
  // The reasoning takes the place of any empty reasoning the template puts before a reply.
  return reasoning ? dropEmptyThink(head) + thinkPrefill(reasoning, thinking, prefill) : head + prefill
}

export function createLmStudioProvider(getServerUrl: () => string = () => ''): LlmProvider {
  let connection: Connection | undefined

  function close(conn: Connection) {
    void conn.client.then(client => client[Symbol.asyncDispose]()).catch(() => {})
  }

  /** The next request reconnects from scratch; requests still using this one finish first. */
  function retire(conn: Connection) {
    if (connection === conn) connection = undefined
    conn.retired = true
    if (!conn.users) close(conn)
  }

  function connect(): Connection {
    const url = normaliseServerUrl(getServerUrl())
    if (connection?.url === url) return connection
    if (connection) retire(connection)
    const client = (async () => {
      await assertReachable(url)
      const { LMStudioClient } = await import('@lmstudio/sdk')
      return new LMStudioClient({ baseUrl: url, logger: quietLogger })
    })()
    connection = { url, client, users: 0, retired: false }
    return connection
  }

  async function withClient<T>(task: (client: LMStudioClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const conn = connect()
    conn.users++
    try {
      return await task(await conn.client)
    } catch (error) {
      if (!signal?.aborted) retire(conn)
      throw error
    } finally {
      conn.users--
      if (conn.retired && !conn.users) close(conn)
    }
  }

  return {
    listModels: (kind = 'llm') => withClient(async (c) => {
      const models = kind === 'llm' ? await c.system.listDownloadedModels('llm') : await c.system.listDownloadedModels('embedding')
      return models
        .map(m => ({ label: m.displayName || m.modelKey, value: m.modelKey }))
        .sort((a, b) => a.label.localeCompare(b.label))
    }),

    generate: ({ model, messages, signal, onText, onReasoning, temperature, maxTokens, jsonSchema, prefill, reasoning, thinking }) => withClient(async (c) => {
      const llm = model ? await c.llm.model(model, { signal }) : await c.llm.model()
      signal.throwIfAborted()

      const options = {
        signal,
        ...(temperature !== undefined && { temperature }),
        ...(maxTokens !== undefined && { maxTokens }),
        ...(jsonSchema && { structured: { type: 'json' as const, jsonSchema } })
      }
      // Carrying reasoning on, the completion starts inside it, where LM Studio wouldn't see it as
      // reasoning: it is taken out of the text here instead, up to the closing tag.
      const thinkingOn = !!reasoning && !!thinking
      const prediction = prefill || reasoning
        ? llm.complete(await continuationPrompt(llm, messages, { prefill, reasoning, thinking }), {
            ...options,
            ...(thinkingOn && { reasoningParsing: { enabled: false, startString: '<think>', endString: '</think>' } })
          })
        : llm.respond(messages, options)
      let reply = thinkingOn ? createThinkSplitter(onText, delta => onReasoning?.(delta), { thinking: true }) : undefined
      try {
        for await (const fragment of prediction) {
          if (fragment.reasoningType === 'none') {
            if (reply) reply.push(fragment.content)
            else onText(fragment.content)
          } else if (fragment.reasoningType === 'reasoning') {
            // Reasoning LM Studio took out itself after all: the rest of the text is the reply.
            reply?.end()
            reply = undefined
            onReasoning?.(fragment.content)
          }
        }
      } finally {
        reply?.end()
      }
      const { stats } = await prediction
      return {
        stopReason: stats.stopReason,
        tokensPerSecond: stats.tokensPerSecond,
        predictedTokens: stats.predictedTokensCount,
        timeToFirstTokenSec: stats.timeToFirstTokenSec
      }
    }, signal),

    embed: (model, texts, signal) => withClient(async (c) => {
      if (!texts.length) return []
      const embedder = await c.embedding.model(model, { signal })
      signal?.throwIfAborted()
      const results = await embedder.embed(texts)
      return results.map(result => result.embedding)
    }, signal)
  }
}
