/**
 * Memory and knowledge for a segment: what each source connected to it, or
 * placed in a group around it, puts into its prompt. Shared by flow runs and
 * a segment's own Send, so both give the model the same context.
 */
import type { ChatMessage, MessageRole } from '../blocks'
import { contextSources } from './graph'
import { bm25, buildChunks, formatContext, searchChunks, terms, type Chunk, type RetrievalHit } from './retrieval'
import { renderTemplate } from './template'
import type { Flow, KnowledgeNode, MemoryNode, Placement, SegmentNode } from './types'

/** Memory or knowledge put into a segment's prompt. */
export interface RecalledContext {
  nodeId: string
  kind: 'memory' | 'knowledge'
  title: string
  placement: Placement
  /** Exactly what went into the prompt; empty when there was nothing to recall. */
  text: string
}

export interface ContextInput {
  flow: Flow
  segment: SegmentNode
  /** Placeholders in notes, queries and instructions are filled in from this. */
  scope: Record<string, unknown>
  /** Entries of store memories, by node id. */
  entries: ReadonlyMap<string, readonly string[]>
  /** The conversation so far, for "recent messages" memories. */
  transcript: readonly ChatMessage[]
  /** Searched for when a query comes out empty: the question being asked. */
  question: string
  embed?: (model: string, texts: string[]) => Promise<number[][]>
  /** Chunks by knowledge node id, kept between segments of a run. */
  chunks?: Map<string, Chunk[]>
}

export interface SegmentContext {
  /** For the system prompt, in order. */
  system: string[]
  /** User messages that go just before the segment's own. */
  messages: ChatMessage[]
  recalled: RecalledContext[]
  hits: RetrievalHit[]
}

const ROLE_NAMES: Record<MessageRole, string> = { system: 'System', user: 'User', assistant: 'Assistant' }

export const formatTranscript = (messages: readonly ChatMessage[]): string =>
  messages.map(m => `${ROLE_NAMES[m.role]}: ${m.content}`).join('\n\n')

const label = (node: { title: string, key: string }) => node.title.trim() || node.key

/** A memory's current text, as `{{memory.<key>}}` reads it. */
export function memoryText(node: MemoryNode, entries: readonly string[], transcript: readonly ChatMessage[]): string {
  if (node.memory === 'notes') return node.content
  if (node.memory === 'buffer') return formatTranscript(transcript.slice(-Math.max(1, node.window)))
  // A multi-line entry stays one list item.
  return entries.slice(-Math.max(1, node.limit)).map(entry => `- ${entry.replace(/\n/g, '\n  ')}`).join('\n')
}

/** A search query from a template, or the question being asked when it comes out empty (e.g. no run input). */
const searchFor = (template: string, input: ContextInput) =>
  renderTemplate(template || '{{input}}', input.scope).trim() || input.question.trim()

function recall(node: MemoryNode, input: ContextInput): string {
  const entries = input.entries.get(node.id) ?? []
  let body: string
  if (node.memory === 'notes') {
    body = renderTemplate(node.content, input.scope)
  } else if (node.memory === 'buffer') {
    body = memoryText(node, entries, input.transcript)
  } else {
    const limit = Math.max(1, node.limit)
    let chosen = entries.slice(-limit)
    if (node.recall === 'relevant' && entries.length > limit) {
      const scores = bm25(terms(searchFor(node.query, input)), entries.map(entry => terms(entry)))
      chosen = scores
        .map((score, index) => ({ score, index }))
        .sort((a, b) => b.score - a.score || b.index - a.index)
        .slice(0, limit)
        .sort((a, b) => a.index - b.index)
        .map(({ index }) => entries[index]!)
    }
    body = chosen.map(entry => `- ${entry}`).join('\n')
  }
  return body.trim() ? `## ${label(node)}\n${body.trim()}` : ''
}

async function retrieve(node: KnowledgeNode, input: ContextInput, hits: RetrievalHit[]): Promise<string> {
  let chunks = input.chunks?.get(node.id)
  if (!chunks) {
    chunks = buildChunks(node.documents, node.chunkSize, node.chunkOverlap)
    input.chunks?.set(node.id, chunks)
  }
  const model = node.embeddingModel.trim()
  if (node.search !== 'keyword' && !model) throw new Error(`"${label(node)}" uses ${node.search} search but has no embedding model.`)
  const found = await searchChunks(chunks, searchFor(node.query, input), {
    mode: node.search,
    topK: node.topK,
    minScore: node.minScore,
    diversify: node.diversify,
    embed: (texts) => {
      if (!input.embed) throw new Error('Semantic search needs an embedding model, which is not available.')
      return input.embed(model, texts)
    }
  })
  hits.push(...found.map(hit => ({ ...hit, source: `${label(node)} › ${hit.source}` })))
  return formatContext(found, renderTemplate(node.instructions, input.scope))
}

/** Recalls every memory and retrieves from every knowledge node the segment gets, outermost group first. */
export async function gatherContext(input: ContextInput): Promise<SegmentContext> {
  const context: SegmentContext = { system: [], messages: [], recalled: [], hits: [] }
  for (const source of contextSources(input.flow, input.segment)) {
    const text = source.kind === 'memory' ? recall(source, input) : await retrieve(source, input, context.hits)
    context.recalled.push({ nodeId: source.id, kind: source.kind, title: label(source), placement: source.placement, text })
    if (!text) continue
    if (source.placement === 'system') context.system.push(text)
    else context.messages.push({ role: 'user', content: text })
  }
  return context
}
