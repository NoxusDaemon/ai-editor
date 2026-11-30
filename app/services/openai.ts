/**
 * LLM access through an OpenAI-compatible HTTP API: hosted services (OpenAI,
 * OpenRouter, Groq, …) and local or self-hosted servers (LM Studio, Ollama,
 * llama.cpp, vLLM, LiteLLM, …). Plain `fetch` with streamed server-sent events,
 * so there is no SDK to load. Requests go through the `fetch` given: in the
 * app, servers on this computer are reached through its Rust side, others
 * through the window, which needs them to accept requests from the app's
 * origin (CORS), as hosted APIs do.
 */
import type { ChatMessage, GenerateStats } from '~/lib/blocks'
import { isLocalHttp } from '~/lib/network'
import { createThinkSplitter, thinkPrefill, type ThinkSplitter } from '~/lib/think'
import type { GenerateRequest, LlmProvider, ModelKind, ModelOption } from './llm'
import type { Fetch } from './localHttp'

export interface OpenAiConfig {
  /** Base URL of the API, e.g. `https://api.openai.com/v1`. */
  url: string
  /** Sent as a bearer token; empty sends none. */
  apiKey: string
}

/** Texts embedded per request, well under the limits servers set. */
export const EMBED_BATCH_SIZE = 64

/** Request fields some servers reject. A server that rejects one is sent requests without it from then on. */
const OPTIONAL_FIELDS = ['stream_options', 'response_format'] as const
type OptionalField = (typeof OPTIONAL_FIELDS)[number]

/** How servers say a request must name a model: "model is required", "you must provide a model parameter", … */
const MODEL_REQUIRED = /^(?=.*\bmodel\b)(?=.*\b(?:required|missing|must|provide|specif))/is

/** OpenAI's finish reasons, as the stop reasons LM Studio reports. */
const STOP_REASONS: Record<string, string> = {
  stop: 'eosFound',
  length: 'maxPredictedTokensReached',
  tool_calls: 'toolCalls',
  function_call: 'toolCalls',
  content_filter: 'contentFilter'
}

/**
 * The API's base URL without trailing slashes, or an endpoint pasted in place
 * of it (`…/v1/chat/completions` becomes `…/v1`). Empty if none is set.
 */
export function normaliseOpenAiUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\/(chat\/completions|completions|embeddings|models)$/, '')
}

/** A request the server answered with an error status. */
export class ServerError extends Error {
  constructor(readonly status: number, readonly detail: string, message: string) {
    super(message)
    this.name = 'ServerError'
  }
}

/** The server's own explanation of an error, from the JSON shapes servers use, or its text. */
async function errorDetail(response: Response): Promise<string> {
  const text = (await response.text().catch(() => '')).trim()
  try {
    const body = JSON.parse(text)
    const error = body?.error
    const message = typeof error === 'string' ? error : error?.message ?? body?.message ?? body?.detail
    if (typeof message === 'string') return message.trim()
  } catch {
    // Not JSON: plain text is shown as it is, an HTML error page not at all.
  }
  return text.startsWith('<') ? '' : text.slice(0, 300)
}

function describeError(status: number, statusText: string, detail: string): string {
  const answer = `The server answered ${status}${statusText ? ` ${statusText}` : ''}${detail ? `: ${detail.replace(/\.$/, '')}` : ''}.`
  if (status === 401 || status === 403) return `${answer} Check the API key in Settings.`
  if (status === 404 && !detail) return `${answer} Check the server address in Settings: it usually ends in /v1.`
  return answer
}

/** The `data` of each server-sent event in a streamed body. */
async function* serverEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let data: string[] = []
  try {
    for (;;) {
      const { value, done } = await reader.read()
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = done ? '' : lines.pop()!
      if (done && lines.at(-1) !== '') lines.push('')
      for (const line of lines) {
        if (line === '') {
          if (data.length) yield data.join('\n')
          data = []
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''))
        }
        // Comments (keep-alives), event names and ids carry nothing used here.
      }
      if (done) return
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

interface StreamChunk {
  choices?: Array<{
    delta?: { content?: unknown, reasoning_content?: unknown, reasoning?: unknown }
    finish_reason?: string | null
  }>
  usage?: { completion_tokens?: number } | null
  error?: { message?: string } | string
}

function parseChunk(data: string): StreamChunk {
  try {
    return JSON.parse(data) as StreamChunk
  } catch {
    throw new Error(`The server sent a reply that isn't JSON: ${data.slice(0, 200)}`)
  }
}

interface ListedModel {
  id: string
  name?: unknown
  type?: unknown
  architecture?: { output_modalities?: unknown }
}

function isEmbeddingModel(model: ListedModel): boolean {
  if (model.type === 'embedding' || model.type === 'embeddings') return true
  const outputs = model.architecture?.output_modalities
  if (Array.isArray(outputs) && outputs.includes('embeddings')) return true
  return /embed/i.test(model.id)
}

export function createOpenAiProvider(getConfig: () => OpenAiConfig, fetcher: Fetch = async (url, init) => fetch(url, init)): LlmProvider {
  /** Fields each server (by address) has rejected. */
  const rejected = new Map<string, Set<OptionalField>>()
  /** The model used when none is chosen, by address of a server that requires one. */
  const firstModels = new Map<string, string>()
  /** Servers (by address) that rejected a chat request naming no model. */
  const needModel = new Set<string>()

  function config(): OpenAiConfig {
    const { url, apiKey } = getConfig()
    const base = normaliseOpenAiUrl(url)
    if (!base) throw new Error('Enter the address of your OpenAI-compatible server in Settings.')
    return { url: base, apiKey: apiKey.trim() }
  }

  async function request(server: OpenAiConfig, path: string, init: { method: string, body?: unknown, signal?: AbortSignal }): Promise<Response> {
    const headers: Record<string, string> = {}
    if (init.body !== undefined) headers['Content-Type'] = 'application/json'
    if (server.apiKey) headers.Authorization = `Bearer ${server.apiKey}`
    let response: Response
    try {
      response = await fetcher(`${server.url}${path}`, {
        method: init.method,
        headers,
        ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
        ...(init.signal && { signal: init.signal })
      })
    } catch (error) {
      if (init.signal?.aborted) throw error
      // Sent by the app itself, which says why it failed; the window's fetch never does, and CORS is a likely cause.
      if (isLocalHttp(server.url)) {
        const reason = error instanceof Error && error.message ? `: ${error.message.replace(/\.$/, '')}` : ''
        throw new Error(`The server at ${server.url} is not reachable${reason}. Check the address in Settings, and that the server is running.`, { cause: error })
      }
      throw new Error(`The server at ${server.url} is not reachable. Check the address in Settings, and that the server accepts requests from other apps (CORS).`, { cause: error })
    }
    if (!response.ok) {
      const detail = await errorDetail(response)
      throw new ServerError(response.status, detail, describeError(response.status, response.statusText, detail))
    }
    return response
  }

  /** Sends a request, leaving out optional fields the server rejects (remembered for next time). */
  async function send(server: OpenAiConfig, path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const known = rejected.get(server.url) ?? new Set<OptionalField>()
    rejected.set(server.url, known)
    for (;;) {
      const sent = Object.fromEntries(Object.entries(body).filter(([key]) => !known.has(key as OptionalField)))
      try {
        return await request(server, path, { method: 'POST', body: sent, signal })
      } catch (error) {
        const field = error instanceof ServerError && error.status >= 400 && error.status < 500
          ? OPTIONAL_FIELDS.find(name => name in sent && error.detail.includes(name))
          : undefined
        if (!field) throw error
        known.add(field)
      }
    }
  }

  async function listModels(kind: ModelKind = 'llm'): Promise<ModelOption[]> {
    const server = config()
    const body = await (await request(server, '/models', { method: 'GET' })).json().catch(() => null)
    const list: unknown = Array.isArray(body?.data) ? body.data : body?.models
    if (!Array.isArray(list)) throw new Error('The server\'s model list wasn\'t understood. Check the address in Settings: it usually ends in /v1.')
    return list
      .filter((model): model is ListedModel => typeof model?.id === 'string' && model.id !== '')
      .filter(model => isEmbeddingModel(model) === (kind === 'embedding'))
      .map(model => ({ label: typeof model.name === 'string' && model.name.trim() ? model.name.trim() : model.id, value: model.id }))
      .sort((a, b) => a.label.localeCompare(b.label))
  }

  /** The model to use when none is chosen and the server requires one: the first it lists. */
  async function firstModel(server: OpenAiConfig): Promise<string> {
    const known = firstModels.get(server.url)
    if (known) return known
    const [first] = await listModels('llm')
    if (!first) throw new Error('The server lists no models. Choose one by name in the model menu.')
    firstModels.set(server.url, first.value)
    return first.value
  }

  /**
   * Sends a chat request. With no model chosen it names none, so the server
   * uses its own: LM Studio and llama.cpp's server the loaded model, instead of
   * loading another. A server that requires a name gets the first model it
   * lists, from then on.
   */
  async function sendChat(server: OpenAiConfig, model: string, body: Record<string, unknown>, signal: AbortSignal): Promise<Response> {
    const named = async () => send(server, '/chat/completions', { model: model || await firstModel(server), ...body }, signal)
    if (model || needModel.has(server.url)) return named()
    try {
      return await send(server, '/chat/completions', body, signal)
    } catch (error) {
      if (!(error instanceof ServerError && error.status >= 400 && error.status < 500 && MODEL_REQUIRED.test(error.detail))) throw error
      needModel.add(server.url)
      return named()
    }
  }

  async function generate({ model, messages, signal, onText, onReasoning, temperature, maxTokens, jsonSchema, prefill = '', reasoning: kept = '', thinking = false }: GenerateRequest): Promise<GenerateStats> {
    const server = config()
    const started = performance.now()
    let firstTokenAt: number | undefined
    let finishReason: string | null = null
    let predictedTokens: number | undefined

    const text = (delta: string) => {
      firstTokenAt ??= performance.now()
      onText(delta)
    }
    const reasoning = (delta: string) => {
      firstTokenAt ??= performance.now()
      onReasoning?.(delta)
    }
    // The reply so far, after its reasoning in tags. A carried-on reply is already past any reasoning,
    // unless it is the reasoning that is carried on: then it ends at the closing tag.
    const carried = thinkPrefill(kept, thinking, prefill)
    const thinkingOn = !!kept && thinking
    const asText: ThinkSplitter = { push: text, end: () => {} }
    let reply = thinkingOn
      ? createThinkSplitter(text, reasoning, { thinking: true })
      : carried ? asText : createThinkSplitter(text, reasoning)

    try {
      // The reply so far goes last, as the assistant's: servers that support it carry it on.
      const chat: ChatMessage[] = carried ? [...messages, { role: 'assistant', content: carried }] : messages
      const response = await sendChat(server, model, {
        messages: chat,
        stream: true,
        stream_options: { include_usage: true },
        ...(temperature !== undefined && { temperature }),
        ...(maxTokens !== undefined && { max_tokens: maxTokens }),
        ...(jsonSchema && { response_format: { type: 'json_schema', json_schema: { name: 'reply', schema: jsonSchema } } })
      }, signal)
      if (!response.body) throw new Error('The server sent an empty reply.')

      for await (const data of serverEvents(response.body)) {
        if (data === '[DONE]') break
        const chunk = parseChunk(data)
        if (chunk.error) {
          const message = typeof chunk.error === 'string' ? chunk.error : chunk.error.message
          throw new Error(`The server stopped with an error: ${message ?? 'no details'}`)
        }
        const choice = chunk.choices?.[0]
        const delta = choice?.delta
        const thought = delta?.reasoning_content ?? delta?.reasoning
        if (typeof thought === 'string' && thought) {
          // A server that takes the reasoning out itself sends only the reply as text, even while reasoning is carried on.
          if (thinkingOn && reply !== asText) {
            reply.end()
            reply = asText
          }
          reasoning(thought)
        }
        if (typeof delta?.content === 'string' && delta.content) reply.push(delta.content)
        if (choice?.finish_reason) finishReason = choice.finish_reason
        if (typeof chunk.usage?.completion_tokens === 'number') predictedTokens = chunk.usage.completion_tokens
      }
      reply.end()
    } catch (error) {
      if (!signal.aborted) throw error
      // Stopped: what came so far is kept, as with LM Studio.
      reply.end()
    }

    const generatingSec = firstTokenAt === undefined ? 0 : (performance.now() - firstTokenAt) / 1000
    return {
      stopReason: signal.aborted ? 'userStopped' : STOP_REASONS[finishReason ?? 'stop'] ?? finishReason!,
      ...(predictedTokens !== undefined && { predictedTokens }),
      ...(predictedTokens && generatingSec > 0 && { tokensPerSecond: predictedTokens / generatingSec }),
      ...(firstTokenAt !== undefined && { timeToFirstTokenSec: (firstTokenAt - started) / 1000 })
    }
  }

  async function embed(model: string, texts: string[], signal?: AbortSignal): Promise<number[][]> {
    if (!texts.length) return []
    if (!model) throw new Error('Choose an embedding model.')
    const server = config()
    const vectors: number[][] = []
    for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
      const input = texts.slice(start, start + EMBED_BATCH_SIZE)
      const body = await (await send(server, '/embeddings', { model, input }, signal)).json().catch(() => null)
      const data: unknown = body?.data
      if (!Array.isArray(data) || data.length !== input.length || !data.every(item => Array.isArray(item?.embedding))) {
        throw new Error(`The server didn't return an embedding for each text. Is ${model} an embedding model?`)
      }
      const ordered = (data as Array<{ index?: number, embedding: number[] }>).toSorted((a, b) => (a.index ?? 0) - (b.index ?? 0))
      vectors.push(...ordered.map(item => item.embedding))
    }
    return vectors
  }

  return { listModels, generate, embed }
}
