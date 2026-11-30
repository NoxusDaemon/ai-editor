/**
 * Runs a flow. A small interpreter walks the graph from Start one node at a
 * time, like a state machine: each node does its work and names the output
 * handle to leave by; the edges on that handle decide what runs next.
 *
 * Paths run at the same time wherever an output has several edges: each path
 * works on its own copy of the run's state (a frame). A node several edges lead
 * into waits until every path that can still reach it has arrived (paths that
 * went another way, e.g. down another case of a condition, aren't waited for),
 * then runs once with their states merged: in a fixed order (where the paths'
 * first nodes are on the canvas, top to bottom), never the order they finished,
 * so a run comes out the same however long each path takes.
 *
 * A segment can score the paths that meet at it (see score.ts) instead of
 * replying freely; its output then names the best path, for a condition.
 *
 * Everything the run can see is in its scope:
 *   input       the run's input
 *   const       constants (Set nodes with Constants on), worked out before the run starts
 *   vars        variables (Set and Ask nodes, segments' "save as")
 *   nodes.<key> { output, text, visits, error, inputs } for every node that has run
 *   last        the output of the previous step (a list, where paths met)
 *   inputs      what arrived at this step: one output, or one per path that met here
 *   paths       the same, by the key of the step each path came from: paths.<key>
 *   loop        { index, iteration, item, total } of the loop being run
 *   branch      { name, index, item, total } of the path being run, when paths split
 *   memory.<key> the current text of each memory
 *   error       the latest error, on an "On error" path
 *
 * Edits made while it runs apply to every step that hasn't started yet: the
 * run asks for the flow as it is now (`RunInput.latest`) before each step and
 * before following its connections, and a segment waiting for its turn with
 * the model is read again once it gets it, just before its request is sent.
 *
 * Side effects (the model, embeddings, asking the user) come in through
 * `RunDeps`, so the engine has no I/O of its own and is fully unit-tested.
 */
import { isMessage, type ChatMessage, type GenerateStats } from '../blocks'
import { ConstantError, evaluateConstants } from './constants'
import { gatherContext, memoryText, type RecalledContext } from './context'
import { evaluate, formatValue, truthy } from './expression'
import { findNode, hasFlowInput, incomingEdges, nextEdges, pathNames, reachability, resolveSettings, type ResolvedSettings } from './graph'
import { extractJson, parseSchema, schemaInstructions, validateJson } from './json-schema'
import { bm25, cosine, terms, type Chunk, type RetrievalHit } from './retrieval'
import { scoredPaths, scoreOutput, scoreRequest, scoreSchema, type ScoredPath } from './score'
import { MAX_STORED_ENTRIES } from './entries'
import { memoryEntries, readableText } from './readable'
import { renderTemplate, renderValue } from './template'
import type {
  AskNode,
  ConditionNode,
  EndNode,
  Flow,
  FlowEdge,
  FlowNode,
  LoopNode,
  NodeKind,
  RecallNode,
  RememberNode,
  SegmentNode,
  SetNode,
  StepNode
} from './types'

export interface GenerateCall {
  model: string
  messages: ChatMessage[]
  temperature?: number
  maxTokens?: number
  /** Ask for JSON matching this schema (constrained decoding where the model supports it). */
  jsonSchema?: object
  signal: AbortSignal
  onText: (delta: string) => void
  onReasoning?: (delta: string) => void
}

export interface AskRequest {
  nodeId: string
  title: string
  prompt: string
  /** Aborted when the run stops or the path asking is cancelled: the question should go away. */
  signal: AbortSignal
}

/** A reply kept to be reused when a segment is sent exactly the same thing again. */
export interface CachedReply {
  text: string
  reasoning: string
  stats: GenerateStats
}

export interface ReplyCache {
  /** Leave out to only fill the cache. */
  get?(key: string): CachedReply | undefined
  set(key: string, reply: CachedReply): void
}

/** What a run gives a segment, before its own messages. */
export interface PreparedSegment {
  node: SegmentNode
  settings: ResolvedSettings
  /** Placeholders in its messages are filled in from this. */
  scope: Record<string, unknown>
  /** The system prompt so far: the flow's and groups', then recalled memory and knowledge. */
  system: string[]
  /** The conversation it sees. */
  history: ChatMessage[]
  /** Memory and knowledge placed as messages, and the outputs of the paths that met here. */
  injected: ChatMessage[]
  recalled: RecalledContext[]
  hits: RetrievalHit[]
}

export interface FinishedSegment {
  text: string
  stats?: GenerateStats
}

export interface RunDeps {
  /** May be called several times at once, by paths running at the same time. */
  generate(call: GenerateCall): Promise<GenerateStats>
  embed?(model: string, texts: string[], signal: AbortSignal): Promise<number[][]>
  /** Resolves to `null` if the person declines, which stops the run. Never called while a question is open. */
  ask?(request: AskRequest): Promise<string | null>
  onEvent?(event: RunEvent): void
  now?(): number
  cache?: ReplyCache
  /**
   * For a run `until` a segment: gets that segment's reply, given what the run gives it (e.g. streaming into its blocks).
   * `stream` shows the reply in the run as it comes in.
   */
  finish?(segment: PreparedSegment, signal: AbortSignal, stream: (delta: { text?: string, reasoning?: string }) => void): Promise<FinishedSegment>
}

export interface RunInput {
  flow: Flow
  /** Model for segments and groups that don't choose one. */
  model: string
  input: string
  signal: AbortSignal
  /**
   * Run only as far as this segment ("run to here"): paths that can't lead to
   * it are dropped, and the run ends once it has run.
   */
  until?: string
  /**
   * The flow as it is now, for edits made during the run: steps that haven't
   * started (and segments not yet sent to the model) use it. Return the same
   * object while nothing has changed.
   */
  latest?: () => Flow
}

export interface TranscriptMessage extends ChatMessage {
  /** Segment or Ask node the message came from. */
  nodeId: string
}

export interface NodeResult {
  output: unknown
  text: string
  visits: number
  error: string | null
  /** Where several paths met at the node: what each brought, in order. */
  inputs?: unknown[]
}

export type StepStatus = 'running' | 'done' | 'error' | 'stopped'

export { formatTranscript, type RecalledContext } from './context'

/** One node run: what went in, what came out. Shown in the run panel. */
export interface RunStep {
  id: string
  nodeId: string
  kind: NodeKind
  title: string
  /** How many times the node has run, including this time (on this path). */
  visit: number
  status: StepStatus
  startedAt: number
  finishedAt?: number
  /** Summary, e.g. the case taken or the loop iteration. */
  detail?: string
  /** Output handle the run left by. */
  handle?: string
  /** Edges the run arrived by: one, or several where paths met. */
  via?: string[]
  /** The path the step ran on, where paths split, e.g. "Critic" or "Item 2 › Critic". */
  branch?: string
  model?: string
  /** Exactly what was sent to the model (last attempt). */
  messages?: ChatMessage[]
  text?: string
  reasoning?: string
  output?: unknown
  attempts?: number
  /** Memory and knowledge recalled into the prompt, in order. */
  recalled?: RecalledContext[]
  hits?: RetrievalHit[]
  stats?: GenerateStats
  error?: string
  /** Things worth knowing that didn't stop the step, e.g. memory entries dropped at the limit. */
  warnings?: string[]
  /** The reply was reused from an earlier run rather than generated again. */
  cached?: boolean
}

export interface RunSnapshot {
  vars: Record<string, unknown>
  nodes: Record<string, NodeResult>
  transcript: TranscriptMessage[]
}

export type RunEvent
  = | { type: 'step', step: RunStep }
    | { type: 'delta', stepId: string, text?: string, reasoning?: string, reset?: boolean }
    | { type: 'update', stepId: string, patch: Partial<RunStep> }
    | { type: 'state', state: RunSnapshot }

export interface RunResult extends RunSnapshot {
  status: 'done' | 'stopped' | 'error'
  output: unknown
  error?: string
  steps: RunStep[]
  /** Entries of store memories with "keep between runs" on, to save back into the flow. */
  memory: Record<string, string[]>
  /** For a run `until` a segment: whether it got there. */
  reached?: boolean
}

/** A problem with the flow itself, reported to the user as is. */
export class FlowError extends Error {
  override name = 'FlowError'
}

class StoppedError extends Error {
  override name = 'StoppedError'
}

interface Entry {
  text: string
  /** When it was written (see `Frame`). */
  stamp: number
}

interface LoopState {
  index: number
  items?: unknown[]
  /** Iterations running at the same time belong to one activation of the loop. */
  activation?: number
  total?: number
}

interface BranchInfo {
  name: string
  index: number
  item: unknown
  total: number
  /** Shown in the run panel. */
  label: string
}

/**
 * The state one path works on. Every change is stamped from one counter for
 * the whole run, so when paths meet, what each changed since they split (its
 * stamps are newer than the split) can be told from what they all inherited.
 */
interface Frame {
  transcript: TranscriptMessage[]
  vars: Record<string, unknown>
  varStamps: Record<string, number>
  results: Record<string, NodeResult>
  resultStamps: Record<string, number>
  /** Stamps of every visit to each node, so visits on several paths add up when they meet. */
  visitStamps: Record<string, number[]>
  memory: Map<string, Entry[]>
  loops: Map<string, LoopState>
  loopStack: string[]
  last: unknown
  lastError: string | null
  inputs: unknown[]
  /** Titles of the nodes `inputs` came from. */
  inputsFrom: string[]
  /** Keys of those nodes. */
  inputsKeys: string[]
  /** A parallel loop's iteration results, by index, once they met again. */
  loopOutput?: unknown[]
  branches: BranchInfo[]
  /** Which branch of each split this path took, from the first split on: orders paths that meet. */
  lineage: number[]
  /** The stamp of each of those splits. */
  forkStamps: number[]
  /** Node it is at: running it, or waiting there for other paths. */
  at: string
  /** Title and key of the node its output came from. */
  from: string
  fromKey: string
  waiting: boolean
  arrivedBy: string[]
  controller: AbortController
}

type Outcome = { kind: 'end', frame: Frame } | { kind: 'error', error: unknown } | { kind: 'declined' }

/** Joins consecutive messages from the same role, which many chat templates require. Drops empty ones. */
export function normalizeMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  const merged: ChatMessage[] = []
  for (const message of messages) {
    const content = message.content.trim()
    if (!content) continue
    const previous = merged.at(-1)
    if (previous?.role === message.role) previous.content = `${previous.content}\n\n${content}`
    else merged.push({ role: message.role, content })
  }
  return merged
}

/** Everything sent to the model for a segment: its system prompt, the conversation, then its own messages. */
export function assembleMessages(prepared: PreparedSegment, own: readonly ChatMessage[], extraSystem: readonly string[] = []): ChatMessage[] {
  const system = [...prepared.system, ...own.filter(m => m.role === 'system').map(m => m.content), ...extraSystem]
  return normalizeMessages([
    { role: 'system', content: system.join('\n\n') },
    ...prepared.history,
    ...prepared.injected,
    ...own.filter(m => m.role !== 'system')
  ])
}

/** The outputs of the paths that met at a segment, as a message for it. */
export function inputsMessage(inputs: readonly unknown[], from: readonly string[]): string {
  const parts = inputs.map((input, i) => `### ${i + 1}. ${from[i] || `Path ${i + 1}`}\n${readableText(input).trim() || '(nothing)'}`)
  return `The paths that led here produced:\n\n${parts.join('\n\n')}`
}

const label = (node: FlowNode) => node.title.trim() || node.key

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`

const listOf = (value: unknown): unknown[] => Array.isArray(value) ? value : value == null ? [] : [value]

/** Orders paths by the branches they took, so merges never depend on timing. */
function byLineage(a: Frame, b: Frame): number {
  for (let i = 0; i < Math.max(a.lineage.length, b.lineage.length); i++) {
    const x = a.lineage[i] ?? -1
    const y = b.lineage[i] ?? -1
    if (x !== y) return x - y
    const sx = a.forkStamps[i] ?? -1
    const sy = b.forkStamps[i] ?? -1
    if (sx !== sy) return sx - sy
  }
  return 0
}

export async function runFlow({ flow: initial, model, input, signal, until, latest: latestFlow }: RunInput, deps: RunDeps): Promise<RunResult> {
  const now = deps.now ?? Date.now
  const steps: RunStep[] = []
  /** Reports an event, keeping the steps returned at the end up to date too (step ids are their index). */
  const emit = (event: RunEvent) => {
    if (event.type === 'update') Object.assign(steps[Number(event.stepId)]!, event.patch)
    deps.onEvent?.(event)
  }

  const chunkCache = new Map<string, Chunk[]>()
  const vectorCache = new Map<string, number[]>()
  const maxSteps = Math.max(1, Math.floor(initial.settings.maxSteps) || 1)

  // ── The flow, as edited during the run ───────────────────────────────
  let flow = initial
  const mergingIn = (graph: Flow) => new Set(graph.nodes.filter(node => incomingEdges(graph, node.id).length > 1).map(node => node.id))
  let reach = reachability(flow)
  let merging = mergingIn(flow)
  const canReach = (from: string, to: string) => reach.get(from)?.has(to) ?? false
  const leadsOn = (id: string) => !until || id === until || canReach(id, until)

  /** Constants, worked out before the run starts and again after an edit. */
  let constants: Record<string, unknown> = {}

  /** Picks up edits made since the last look. */
  function refresh() {
    const next = latestFlow?.()
    if (!next || next === flow) return
    flow = next
    reach = reachability(flow)
    merging = mergingIn(flow)
    try {
      constants = evaluateConstants(flow, input)
    } catch {
      // A constant half-way through being edited: keep the values it had.
    }
  }

  /** A node as it is now, or as it was if it has since been deleted (or changed kind). */
  function fresh<T extends FlowNode>(node: T): T {
    refresh()
    const now = findNode(flow, node.id)
    return now?.kind === node.kind ? now as T : node
  }

  /** Steps taken so far, across every path. */
  let count = 0
  /** Questions wait for the one before them, so paths never open two at once. */
  let asking: Promise<unknown> = Promise.resolve()
  let clock = 0
  const tick = () => ++clock

  // ── Model calls at once ──────────────────────────────────────────────
  const limit = Math.max(1, Math.floor(flow.settings.concurrency) || 1)
  let active = 0
  const queue: (() => void)[] = []
  async function withSlot<T>(slotSignal: AbortSignal, work: () => Promise<T>): Promise<T> {
    if (active < limit) {
      active++
    } else {
      // A finishing call hands its slot straight over, so nothing can jump the queue.
      await new Promise<void>((resolve, reject) => {
        const take = () => {
          slotSignal.removeEventListener('abort', cancel)
          resolve()
        }
        const cancel = () => {
          queue.splice(queue.indexOf(take), 1)
          reject(new StoppedError('Stopped'))
        }
        if (slotSignal.aborted) return reject(new StoppedError('Stopped'))
        slotSignal.addEventListener('abort', cancel, { once: true })
        queue.push(take)
      })
    }
    try {
      return await work()
    } finally {
      const next = queue.shift()
      if (next) next()
      else active--
    }
  }

  // ── Paths ────────────────────────────────────────────────────────────
  /** Stopping the run, a failure or reaching End stops every path. */
  const all = new AbortController()
  const stopAll = () => all.abort()
  signal.addEventListener('abort', stopAll)

  function controllerFor(): AbortController {
    const controller = new AbortController()
    if (all.signal.aborted) controller.abort()
    else all.signal.addEventListener('abort', () => controller.abort(), { once: true })
    return controller
  }

  const live = new Set<Frame>()
  const groups = new Map<string, { node: StepNode, frames: Frame[], since: number }>()
  const ended: Frame[] = []
  let outcome = null as Outcome | null
  let latest: Frame | null = null
  let finishRun!: () => void
  const finished = new Promise<void>((resolve) => {
    finishRun = resolve
  })

  const root: Frame = {
    transcript: [],
    vars: {},
    varStamps: {},
    results: {},
    resultStamps: {},
    visitStamps: {},
    memory: new Map(),
    loops: new Map(),
    loopStack: [],
    last: null,
    lastError: null,
    inputs: [],
    inputsFrom: [],
    inputsKeys: [],
    branches: [],
    lineage: [],
    forkStamps: [],
    at: '',
    from: '',
    fromKey: '',
    waiting: false,
    arrivedBy: [],
    controller: controllerFor()
  }
  for (const node of flow.nodes) {
    if (node.kind === 'memory' && node.memory === 'store') root.memory.set(node.id, node.entries.map(text => ({ text, stamp: 0 })))
  }

  const throwIfStopped = (f: Frame) => {
    if (f.controller.signal.aborted) throw new StoppedError('Stopped')
  }

  const entriesOf = (f: Frame) => new Map([...f.memory].map(([id, entries]) => [id, entries.map(entry => entry.text)]))

  function writeMemory(f: Frame, id: string, text: string, step: RunStep) {
    const entries = f.memory.get(id)
    if (!entries) return
    entries.push({ text, stamp: tick() })
    if (entries.length <= MAX_STORED_ENTRIES) return
    const dropped = entries.length - MAX_STORED_ENTRIES
    entries.splice(0, dropped)
    const store = flow.nodes.find(node => node.id === id)
    step.warnings = [...step.warnings ?? [], `“${store ? label(store) : 'Memory'}” is full (${MAX_STORED_ENTRIES} entries), so ${dropped === 1 ? 'its oldest entry was' : `its oldest ${dropped} entries were`} dropped.`]
    emit({ type: 'update', stepId: step.id, patch: { warnings: step.warnings } })
  }

  function setVar(f: Frame, name: string, value: unknown) {
    f.vars[name] = value
    f.varStamps[name] = tick()
  }

  function scope(f: Frame): Record<string, unknown> {
    const top = f.loopStack.at(-1)
    const state = top ? f.loops.get(top) : undefined
    const loopNode = top ? findNode(flow, top) as LoopNode | undefined : undefined
    const entries = entriesOf(f)
    const memoryScope: Record<string, string> = {}
    for (const node of flow.nodes) if (node.kind === 'memory') memoryScope[node.key] = memoryText(node, entries.get(node.id) ?? [], f.transcript)
    const branch = f.branches.at(-1)
    return {
      input,
      const: constants,
      vars: f.vars,
      nodes: f.results,
      last: f.last,
      inputs: f.inputs,
      paths: Object.fromEntries(pathNames(f.inputsKeys).map((name, i) => [name, f.inputs[i] ?? null])),
      error: f.lastError,
      memory: memoryScope,
      branch: branch ? { name: branch.name, index: branch.index, item: branch.item, total: branch.total } : null,
      loop: state && loopNode
        ? {
            index: state.index,
            iteration: state.index + 1,
            item: state.items?.[state.index] ?? null,
            total: state.total ?? (state.items ? state.items.length : loopNode.mode === 'count' ? loopNode.count : null)
          }
        : null
    }
  }

  function record(f: Frame, node: FlowNode, output: unknown, text = formatValue(output)) {
    const stamp = tick()
    const visits = [...f.visitStamps[node.key] ?? [], stamp]
    f.visitStamps[node.key] = visits
    f.resultStamps[node.key] = stamp
    f.results[node.key] = { output, text, visits: visits.length, error: null, ...(f.inputs.length > 1 && { inputs: f.inputs }) }
    f.last = output
  }

  function recordError(f: Frame, node: FlowNode, message: string) {
    const stamp = tick()
    const visits = [...f.visitStamps[node.key] ?? [], stamp]
    f.visitStamps[node.key] = visits
    f.resultStamps[node.key] = stamp
    f.results[node.key] = { output: null, text: '', visits: visits.length, error: message }
    f.lastError = message
    f.last = null
  }

  const branchPath = (f: Frame) => f.branches.map(branch => branch.label).join(' › ')

  function startStep(f: Frame, node: FlowNode, via: string[]): RunStep {
    if (++count > maxSteps) {
      throw new FlowError(`Stopped after ${maxSteps} steps. A loop may never end: add a condition or loop limit, or raise the step limit in the flow settings.`)
    }
    const path = branchPath(f)
    const step: RunStep = {
      id: String(steps.length),
      nodeId: node.id,
      kind: node.kind,
      title: label(node),
      visit: (f.results[node.key]?.visits ?? 0) + 1,
      status: 'running',
      startedAt: now(),
      ...(via.length && { via }),
      ...(path && { branch: path })
    }
    steps.push(step)
    emit({ type: 'step', step: { ...step } })
    return step
  }

  /** Marks a step finished (unless it already is) and, off the split paths, reports the run's state. */
  function complete(f: Frame, step: RunStep, patch: Partial<RunStep> = {}) {
    if (step.status !== 'running' && !patch.status) return
    emit({ type: 'update', stepId: step.id, patch: { status: 'done', finishedAt: now(), ...patch } })
    latest = f
    if (!f.branches.length) emit({ type: 'state', state: structuredClone({ vars: f.vars, nodes: f.results, transcript: f.transcript }) })
  }

  /** Embeds texts with the knowledge node's model, reusing vectors already computed in this run. */
  async function embedTexts(f: Frame, modelKey: string, texts: string[]): Promise<number[][]> {
    if (!deps.embed) throw new FlowError('Semantic search needs an embedding model, which is not available.')
    const missing = [...new Set(texts.filter(text => !vectorCache.has(`${modelKey}\u0000${text}`)))]
    if (missing.length) {
      const vectors = await deps.embed(modelKey, missing, f.controller.signal)
      missing.forEach((text, i) => vectorCache.set(`${modelKey}\u0000${text}`, vectors[i]!))
    }
    return texts.map(text => vectorCache.get(`${modelKey}\u0000${text}`)!)
  }

  function history(f: Frame, settings: ResolvedSettings): ChatMessage[] {
    const messages = f.transcript.map(({ role, content }) => ({ role, content }))
    if (settings.context === 'isolated') return []
    if (settings.context === 'window') return messages.slice(-Math.max(1, settings.window))
    return messages
  }

  async function prepare(f: Frame, node: SegmentNode): Promise<PreparedSegment & { own: ChatMessage[], scoring: ScoredPath[] | null }> {
    const settings = resolveSettings(flow, model, node)
    const s = scope(f)
    const own = node.blocks.filter(isMessage).map(block => ({ role: block.role, content: renderTemplate(block.content, s) }))
    const turns = own.filter(m => m.role !== 'system')
    const context = await gatherContext({
      flow,
      segment: node,
      scope: s,
      entries: entriesOf(f),
      transcript: f.transcript,
      // Searched for when a query is empty: the question this segment asks, or the latest one in the conversation.
      question: (turns.findLast(m => m.role === 'user') ?? f.transcript.findLast(m => m.role === 'user'))?.content ?? '',
      embed: (embeddingModel, texts) => embedTexts(f, embeddingModel, texts),
      chunks: chunkCache
    })
    throwIfStopped(f)
    const injected = [...context.messages]
    const scoring = node.score.enabled ? scoredPaths(f.inputs, f.inputsKeys, f.inputsFrom) : null
    if (scoring) injected.push({ role: 'user', content: scoreRequest(scoring, node.score.min, node.score.max) })
    else if (node.showInputs && f.inputs.length > 1) injected.push({ role: 'user', content: inputsMessage(f.inputs, f.inputsFrom) })
    return {
      node,
      settings,
      scope: s,
      system: [...settings.system.map(text => renderTemplate(text, s)), ...context.system],
      history: history(f, settings),
      injected,
      recalled: context.recalled,
      hits: context.hits,
      own,
      scoring
    }
  }

  /**
   * A segment that asks the model first waits for a turn (other paths may be
   * using every one), then reads itself again, so edits made while it waited
   * are what gets sent.
   */
  async function runSegment(f: Frame, reached: SegmentNode, step: RunStep): Promise<string> {
    const node = fresh(reached)
    if (!node.generate && until !== node.id) return sendSegment(f, node, step)
    return withSlot(f.controller.signal, () => {
      const current = fresh(node)
      if (label(current) !== step.title) emit({ type: 'update', stepId: step.id, patch: { title: label(current) } })
      return sendSegment(f, current, step)
    })
  }

  async function sendSegment(f: Frame, node: SegmentNode, step: RunStep): Promise<string> {
    const prepared = await prepare(f, node)
    const { settings, own, scoring } = prepared
    const turns = normalizeMessages(own.filter(m => m.role !== 'system'))

    let schema: Record<string, unknown> | null = null
    if (scoring) {
      // The scoring message already says what to reply with; the segment's own schema doesn't apply.
      if (!node.generate) throw new FlowError(`"${label(node)}" scores the paths, so it needs "Ask the model for a reply" on.`)
      schema = scoreSchema(scoring, node.score.min, node.score.max)
    } else if (node.schema.trim()) {
      const parsed = parseSchema(node.schema)
      if (!parsed.ok) throw new FlowError(`"${label(node)}": ${parsed.error}`)
      schema = parsed.schema
    }
    /** A reply matching the schema, as the segment's output. */
    const outputOf = (value: unknown) => scoring ? scoreOutput(value as Record<string, unknown>, scoring) : value
    let messages = assembleMessages(prepared, own, schema && node.generate && !scoring ? [schemaInstructions(schema)] : [])
    emit({ type: 'update', stepId: step.id, patch: { model: settings.model || 'Default model', messages, hits: prepared.hits, recalled: prepared.recalled } })

    let output: unknown
    let text: string
    if (until === node.id && deps.finish) {
      const finished = await deps.finish(prepared, f.controller.signal, delta => emit({ type: 'delta', stepId: step.id, ...delta }))
      throwIfStopped(f)
      text = finished.text
      output = text
      if (schema) {
        const json = extractJson(text)
        if (json.ok && !validateJson(json.value, schema).length) output = outputOf(json.value)
      }
      emit({ type: 'update', stepId: step.id, patch: { text, ...(finished.stats && { stats: finished.stats }) } })
    } else if (!node.generate) {
      text = turns.at(-1)?.content ?? ''
      output = text
    } else {
      if (!messages.some(m => m.role !== 'system')) {
        throw new FlowError(`"${label(node)}" has nothing to send: add a user message, or give it the conversation as context.`)
      }
      const attempts = 1 + (schema ? Math.max(0, Math.floor(node.retries)) : 0)
      let attempt = 0
      for (;;) {
        attempt++
        let reply = ''
        let reasoning = ''
        if (attempt > 1) emit({ type: 'delta', stepId: step.id, reset: true })
        const call = {
          model: settings.model,
          messages,
          ...(settings.temperature !== null && { temperature: settings.temperature }),
          ...(settings.maxTokens !== null && { maxTokens: settings.maxTokens }),
          ...(schema && { jsonSchema: schema })
        }
        const key = deps.cache ? JSON.stringify(call) : ''
        const cached = deps.cache?.get?.(key)
        let stats: GenerateStats
        if (cached) {
          reply = cached.text
          reasoning = cached.reasoning
          stats = cached.stats
          if (reasoning) emit({ type: 'delta', stepId: step.id, reasoning })
          emit({ type: 'delta', stepId: step.id, text: reply })
        } else {
          stats = await deps.generate({
            ...call,
            signal: f.controller.signal,
            onText: (delta) => {
              reply += delta
              emit({ type: 'delta', stepId: step.id, text: delta })
            },
            onReasoning: (delta) => {
              reasoning += delta
              emit({ type: 'delta', stepId: step.id, reasoning: delta })
            }
          })
          throwIfStopped(f)
          deps.cache?.set(key, { text: reply, reasoning, stats })
        }
        emit({ type: 'update', stepId: step.id, patch: { stats, attempts: attempt, text: reply, reasoning, ...(cached && { cached: true }) } })
        text = reply
        if (!schema) {
          output = reply
          break
        }
        const json = extractJson(reply)
        const problems = json.ok ? validateJson(json.value, schema) : [json.error]
        if (!problems.length) {
          output = json.ok ? outputOf(json.value) : null
          break
        }
        if (attempt >= attempts) {
          throw new FlowError(`"${label(node)}" replied with JSON that doesn't match its schema: ${problems.slice(0, 3).join('; ')}`)
        }
        messages = [
          ...messages,
          { role: 'assistant', content: reply },
          { role: 'user', content: `That reply does not match the required JSON Schema:\n${problems.map(p => `- ${p}`).join('\n')}\nReply again with only JSON that matches the schema.` }
        ]
        emit({ type: 'update', stepId: step.id, patch: { messages } })
      }
    }

    record(f, node, output, text)
    if (node.saveAs.trim()) setVar(f, node.saveAs.trim(), output)
    // Structured output is saved as readable text, not JSON (see readable.ts).
    const remembered = typeof output === 'string' ? [text.trim()].filter(Boolean) : memoryEntries(output)
    for (const id of node.memoryWrites) for (const entry of remembered) writeMemory(f, id, entry, step)
    if (!settings.ephemeral) {
      f.transcript.push(...turns.map(m => ({ ...m, nodeId: node.id })))
      if ((node.generate || until === node.id) && text.trim()) f.transcript.push({ role: 'assistant', content: text.trim(), nodeId: node.id })
    }
    emit({
      type: 'update',
      stepId: step.id,
      patch: { output, text, detail: settings.ephemeral ? 'Setup only — not kept in the conversation' : undefined }
    })
    return 'out'
  }

  function runCondition(f: Frame, node: ConditionNode, step: RunStep): string {
    const s = scope(f)
    const index = node.branches.findIndex(branch => truthy(evaluate(branch.expression, s)))
    const branch = node.branches[index]
    const detail = branch ? `Took “${branch.label.trim() || branch.expression.trim() || `Case ${index + 1}`}”` : 'Took “Else”'
    record(f, node, branch ? branch.label.trim() || `case${index + 1}` : 'else')
    emit({ type: 'update', stepId: step.id, patch: { detail, output: f.last } })
    return branch?.id ?? 'else'
  }

  /** Returns the handle to leave by, or the iterations of a parallel loop to start. */
  function runLoop(f: Frame, node: LoopNode, step: RunStep): string | Frame[] {
    let state = f.loops.get(node.id)
    const max = Math.max(1, Math.floor(node.max) || 1)

    // A parallel loop's iterations have met again here.
    if (state?.activation !== undefined) {
      const output = f.loopOutput ?? []
      f.loopOutput = undefined
      f.loops.delete(node.id)
      f.loopStack.splice(f.loopStack.lastIndexOf(node.id), 1)
      record(f, node, output)
      emit({ type: 'update', stepId: step.id, patch: { detail: `Done after ${plural(output.length, 'iteration')}, at the same time`, output } })
      return 'done'
    }

    if (!state && node.parallel && node.mode !== 'while') {
      const items = node.mode === 'forEach' ? listOf(evaluate(node.items, scope(f))) : Array.from({ length: Math.max(0, Math.floor(node.count)) }, (_, i) => i)
      const total = Math.min(items.length, max)
      record(f, node, items.slice(0, total))
      if (!total) {
        emit({ type: 'update', stepId: step.id, patch: { detail: 'Nothing to repeat', output: [] } })
        f.last = []
        return 'done'
      }
      complete(f, step, {
        output: f.last,
        detail: `${plural(total, 'iteration')} at the same time${items.length > total ? ` (limited to ${max})` : ''}`,
        handle: 'body'
      })
      const activation = tick()
      return Array.from({ length: total }, (_, index) => {
        const child = fork(f, index, { name: String(index), index, item: items[index] ?? null, total, label: `Item ${index + 1}` }, activation)
        child.loops.set(node.id, { index, items: node.mode === 'forEach' ? items : undefined, activation, total })
        child.loopStack.push(node.id)
        return child
      })
    }

    if (state) {
      state.index++
    } else {
      state = { index: 0 }
      if (node.mode === 'forEach') state.items = listOf(evaluate(node.items, scope(f)))
      f.loops.set(node.id, state)
      f.loopStack.push(node.id)
    }
    let more: boolean
    if (node.mode === 'count') more = state.index < Math.floor(node.count)
    else if (node.mode === 'forEach') more = state.index < state.items!.length
    else more = truthy(evaluate(node.condition, scope(f)))
    const limited = more && state.index >= max
    if (more && !limited) {
      const total = node.mode === 'count' ? Math.floor(node.count) : node.mode === 'forEach' ? state.items!.length : null
      record(f, node, state.items?.[state.index] ?? state.index)
      emit({ type: 'update', stepId: step.id, patch: { detail: `Iteration ${state.index + 1}${total === null ? '' : ` of ${total}`}`, output: f.last } })
      return 'body'
    }
    f.loops.delete(node.id)
    f.loopStack.splice(f.loopStack.lastIndexOf(node.id), 1)
    record(f, node, { iterations: state.index })
    emit({
      type: 'update',
      stepId: step.id,
      patch: { detail: limited ? `Stopped at the limit of ${max} iterations` : `Done after ${plural(state.index, 'iteration')}`, output: f.last }
    })
    return 'done'
  }

  function runSet(f: Frame, node: SetNode, step: RunStep): string {
    const assigned: Record<string, unknown> = {}
    for (const assignment of node.assignments) {
      const name = assignment.name.trim()
      if (!name) continue
      const value = evaluate(assignment.expression, scope(f))
      setVar(f, name, value)
      assigned[name] = value
    }
    record(f, node, assigned)
    emit({ type: 'update', stepId: step.id, patch: { output: assigned, detail: Object.keys(assigned).join(', ') || undefined } })
    return 'out'
  }

  async function runAsk(f: Frame, node: AskNode, step: RunStep): Promise<string> {
    const ask = deps.ask
    if (!ask) throw new FlowError('This run cannot ask questions.')
    const prompt = renderTemplate(node.prompt, scope(f))
    emit({ type: 'update', stepId: step.id, patch: { detail: 'Waiting for an answer…' } })
    const question = asking.then(() => {
      throwIfStopped(f)
      return ask({ nodeId: node.id, title: label(node), prompt, signal: f.controller.signal })
    })
    asking = question.catch(() => {})
    const answer = await question
    throwIfStopped(f)
    if (answer === null) throw new StoppedError('Declined')
    record(f, node, answer)
    if (node.saveAs.trim()) setVar(f, node.saveAs.trim(), answer)
    if (node.addToConversation && answer.trim()) f.transcript.push({ role: 'user', content: answer.trim(), nodeId: node.id })
    emit({ type: 'update', stepId: step.id, patch: { output: answer, detail: undefined } })
    return 'out'
  }

  /** The store memory a Recall or Remember step uses. */
  function storeOf(node: RecallNode | RememberNode) {
    const store = findNode(flow, node.memoryId)
    if (store?.kind !== 'memory' || store.memory !== 'store') throw new FlowError(`"${label(node)}" has no store memory to use.`)
    return store
  }

  async function runRecall(f: Frame, node: RecallNode, step: RunStep): Promise<string> {
    const store = storeOf(node)
    const entries = (f.memory.get(store.id) ?? []).map(entry => entry.text)
    const query = renderTemplate(node.query, scope(f)).trim()
    const limit = Math.max(1, Math.floor(node.limit) || 1)
    let found: string[]
    let how: string
    if (!query || node.mode === 'recent' || !entries.length) {
      found = entries.slice(-limit)
      how = 'the latest'
    } else {
      let scores: number[]
      if (node.mode === 'semantic') {
        const model = node.embeddingModel.trim()
        const [queryVector, ...vectors] = await embedTexts(f, model, [query, ...entries])
        throwIfStopped(f)
        scores = vectors.map(vector => cosine(queryVector!, vector))
      } else {
        scores = bm25(terms(query), entries.map(entry => terms(entry)))
      }
      found = scores
        .map((score, index) => ({ score, index }))
        .filter(({ score }) => node.mode === 'semantic' || score > 0)
        .sort((a, b) => b.score - a.score || b.index - a.index)
        .slice(0, limit)
        .map(({ index }) => entries[index]!)
      how = 'the most relevant'
    }
    record(f, node, found, found.map(entry => `- ${entry}`).join('\n'))
    if (node.saveAs.trim()) setVar(f, node.saveAs.trim(), found)
    emit({ type: 'update', stepId: step.id, patch: { output: found, detail: `${plural(found.length, 'entry', 'entries')}, ${how} of ${entries.length} in “${label(store)}”` } })
    return 'out'
  }

  function runRemember(f: Frame, node: RememberNode, step: RunStep): string {
    const store = storeOf(node)
    const text = renderTemplate(node.text, scope(f), readableText).trim()
    const entries = f.memory.get(store.id) ?? []
    f.memory.set(store.id, entries)
    let detail: string
    let output: unknown = text
    if (node.mode === 'forget') {
      const needle = text.toLowerCase()
      const kept = needle ? entries.filter(entry => !entry.text.toLowerCase().includes(needle)) : entries
      output = entries.length - kept.length
      entries.splice(0, entries.length, ...kept)
      detail = `Forgot ${plural(output as number, 'entry', 'entries')}`
    } else {
      if (node.mode === 'replace') entries.splice(0)
      if (text) writeMemory(f, store.id, text, step)
      detail = node.mode === 'replace' ? 'Replaced every entry' : text ? 'Added an entry' : 'Nothing to add'
    }
    record(f, node, output)
    emit({ type: 'update', stepId: step.id, patch: { output, detail: `${detail} in “${label(store)}”` } })
    return 'out'
  }

  function runEnd(f: Frame, node: EndNode, step: RunStep) {
    const output = renderValue(node.output.trim() || '{{last}}', scope(f))
    record(f, node, output)
    emit({ type: 'update', stepId: step.id, patch: { output } })
  }

  // ── Splitting and merging paths ──────────────────────────────────────

  /** A copy of `parent` for one branch of a split. All branches of one split share its stamp. */
  function fork(parent: Frame, index: number, branch: BranchInfo, splitStamp: number): Frame {
    const child: Frame = {
      transcript: [...parent.transcript],
      vars: { ...parent.vars },
      varStamps: { ...parent.varStamps },
      results: { ...parent.results },
      resultStamps: { ...parent.resultStamps },
      visitStamps: { ...parent.visitStamps },
      memory: new Map([...parent.memory].map(([id, entries]) => [id, [...entries]])),
      loops: new Map([...parent.loops].map(([id, state]) => [id, { ...state }])),
      loopStack: [...parent.loopStack],
      last: parent.last,
      lastError: parent.lastError,
      inputs: parent.inputs,
      inputsFrom: parent.inputsFrom,
      inputsKeys: parent.inputsKeys,
      branches: [...parent.branches, branch],
      lineage: [...parent.lineage, index],
      forkStamps: [...parent.forkStamps, splitStamp],
      at: parent.at,
      from: parent.from,
      fromKey: parent.fromKey,
      waiting: false,
      arrivedBy: [],
      controller: controllerFor()
    }
    live.add(child)
    return child
  }

  /**
   * One frame from the paths that met at a node, in their fixed order. Where
   * two paths changed the same variable, the later path wins. Visits add up,
   * memory entries are kept from every path, and the conversation carries on
   * from before they split, with each path's messages after it if `keepMessages`.
   */
  function mergeFrames(frames: Frame[], keepMessages: boolean): Frame {
    if (frames.length === 1) {
      const only = frames[0]!
      only.waiting = false
      only.inputs = [only.last]
      only.inputsFrom = [only.from]
      only.inputsKeys = [only.fromKey]
      return only
    }
    const first = frames[0]!
    // Where the paths split: the first split they didn't all take the same branch of.
    let depth = 0
    while (first.lineage[depth] !== undefined && frames.every(f => f.lineage[depth] === first.lineage[depth] && f.forkStamps[depth] === first.forkStamps[depth])) depth++
    const splits = frames.map(f => f.forkStamps[depth]).filter((stamp): stamp is number => stamp !== undefined)
    const split = splits.length ? Math.min(...splits) : 0

    const vars = { ...first.vars }
    const varStamps = { ...first.varStamps }
    for (const f of frames) {
      for (const [name, stamp] of Object.entries(f.varStamps)) {
        if (stamp > split) {
          vars[name] = f.vars[name]
          varStamps[name] = stamp
        }
      }
    }

    const results: Record<string, NodeResult> = {}
    const resultStamps: Record<string, number> = {}
    const visitStamps: Record<string, number[]> = {}
    for (const key of new Set(frames.flatMap(f => Object.keys(f.results)))) {
      const visits = [...new Set(frames.flatMap(f => f.visitStamps[key] ?? []))].sort((a, b) => a - b)
      let chosen = first.results[key]
      let stamp = first.resultStamps[key] ?? 0
      for (const f of frames) {
        if (f.results[key] && (f.resultStamps[key] ?? 0) > split) {
          chosen = f.results[key]
          stamp = f.resultStamps[key]!
        }
      }
      chosen ??= frames.find(f => f.results[key])!.results[key]!
      results[key] = { ...chosen, visits: visits.length || chosen.visits }
      resultStamps[key] = stamp
      visitStamps[key] = visits
    }

    const memory = new Map<string, Entry[]>()
    for (const [id, entries] of first.memory) {
      memory.set(id, [...entries.filter(entry => entry.stamp <= split), ...frames.flatMap(f => (f.memory.get(id) ?? []).filter(entry => entry.stamp > split))])
    }

    // The conversation they all share (the same message objects), then each path's own.
    let shared = 0
    while (shared < first.transcript.length && frames.every(f => f.transcript[shared] === first.transcript[shared])) shared++
    const transcript = [...first.transcript.slice(0, shared), ...keepMessages ? frames.flatMap(f => f.transcript.slice(shared)) : []]

    const inputs = frames.map(f => f.last)
    return {
      transcript,
      vars,
      varStamps,
      results,
      resultStamps,
      visitStamps,
      memory,
      loops: new Map([...first.loops].map(([id, state]) => [id, { ...state }])),
      loopStack: [...first.loopStack],
      last: inputs,
      lastError: frames.map(f => f.lastError).findLast(error => error !== null) ?? null,
      inputs,
      inputsFrom: frames.map(f => f.from),
      inputsKeys: frames.map(f => f.fromKey),
      branches: first.branches.slice(0, depth),
      lineage: [...first.lineage],
      forkStamps: [...first.forkStamps],
      at: first.at,
      from: first.from,
      fromKey: first.fromKey,
      waiting: false,
      arrivedBy: frames.flatMap(f => f.arrivedBy),
      controller: controllerFor()
    }
  }

  /** Whether another path could still arrive at the node `group` waits at. */
  function blocked(group: { node: StepNode, frames: Frame[] }): boolean {
    const id = group.node.id
    for (const f of live) {
      if (group.frames.includes(f) || (f.waiting && f.at === id)) continue
      if (canReach(f.at, id)) return true
    }
    return false
  }

  /** Stops the paths still on their way to `node`. */
  function cancelArrivals(node: StepNode, keep: Frame) {
    for (const f of [...live]) {
      if (f === keep || !(canReach(f.at, node.id) || (f.waiting && f.at === node.id))) continue
      f.controller.abort()
      if (f.waiting) {
        live.delete(f)
        for (const [key, group] of groups) {
          group.frames = group.frames.filter(other => other !== f)
          if (!group.frames.length) groups.delete(key)
        }
      }
    }
  }

  function fire(key: string) {
    const group = groups.get(key)!
    groups.delete(key)
    const frames = group.frames.sort(byLineage)
    for (const f of frames) live.delete(f)
    const node = group.node
    let loopOutput: unknown[] | undefined
    if (node.kind === 'loop' && key.includes('#')) {
      const state = frames[0]!.loops.get(node.id)!
      loopOutput = Array.from({ length: state.total ?? frames.length }, () => null)
      for (const f of frames) loopOutput[f.loops.get(node.id)!.index] = f.last
    }
    const merged = mergeFrames(frames, node.merge.keepMessages)
    if (loopOutput) merged.loopOutput = loopOutput
    live.add(merged)
    if (node.merge.wait === 'first') cancelArrivals(node, merged)
    launch(merged, node, frames.flatMap(f => f.arrivedBy), true)
  }

  /** A path reaches a node several paths lead into: it waits there for the others. */
  function arrive(f: Frame, node: StepNode, via: string[]) {
    f.waiting = true
    f.at = node.id
    f.arrivedBy = via
    const activation = node.kind === 'loop' ? f.loops.get(node.id)?.activation : undefined
    const key = activation === undefined ? node.id : `${node.id}#${activation}`
    const group = groups.get(key)
    if (group) group.frames.push(f)
    else groups.set(key, { node, frames: [f], since: tick() })
    if (node.merge.wait === 'first') fire(key)
  }

  /** Runs every merge that has nothing left to wait for; when nothing runs, ends the run. */
  function settle() {
    refresh()
    if (outcome) {
      for (const group of groups.values()) group.frames.forEach(f => live.delete(f))
      groups.clear()
    } else {
      for (let fired = true; fired;) {
        fired = false
        for (const [key, group] of groups) {
          if (!blocked(group)) {
            fire(key)
            fired = true
            break
          }
        }
      }
      // Paths waiting for each other in a cycle: the one that has waited longest goes first.
      if (groups.size && ![...live].some(f => !f.waiting)) {
        const [key] = [...groups].sort(([, a], [, b]) => a.since - b.since)[0]!
        fire(key)
      }
    }
    if (!live.size && !groups.size) finishRun()
  }

  /** A path ends: nothing more is connected, or it can't lead to the `until` segment. */
  function endPath(f: Frame) {
    live.delete(f)
    ended.push(f)
  }

  function failed(f: Frame, error: unknown) {
    live.delete(f)
    if (outcome) return
    if (error instanceof StoppedError && error.message === 'Declined' && !f.controller.signal.aborted) {
      // Declining a question stops the whole run.
      outcome = { kind: 'declined' }
      all.abort()
    } else if (!(error instanceof StoppedError) && !f.controller.signal.aborted) {
      outcome = { kind: 'error', error }
      all.abort()
    }
  }

  function launch(f: Frame, node: FlowNode, via: string[], merged = false) {
    f.at = node.id
    travel(f, node, via, merged).then(settle, (error: unknown) => {
      failed(f, error)
      settle()
    })
  }

  /**
   * Sends a path on along `edges`: down the only one, or split into a copy per
   * edge. Returns where to go next, or `null` if the path ended or split.
   */
  function dispatch(f: Frame, from: FlowNode, edges: FlowEdge[]): { node: FlowNode, via: string[] } | null {
    const targets = edges.flatMap((edge) => {
      const target = findNode(flow, edge.target)
      return target && leadsOn(target.id) ? [{ edge, target }] : []
    })
    f.from = label(from)
    f.fromKey = from.key
    f.inputs = [f.last]
    f.inputsFrom = [f.from]
    f.inputsKeys = [f.fromKey]
    if (!targets.length) {
      endPath(f)
      return null
    }
    if (targets.length === 1) return { node: targets[0]!.target, via: [targets[0]!.edge.id] }
    const splitStamp = tick()
    const children = targets.map(({ target }, index) =>
      fork(f, index, { name: target.key, index, item: null, total: targets.length, label: label(target) }, splitStamp))
    live.delete(f)
    children.forEach((child, i) => launch(child, targets[i]!.target, [targets[i]!.edge.id]))
    return null
  }

  /**
   * Walks a path from `start` until it ends, splits, or waits where paths meet.
   * `merged`: the path is the result of a merge at `start`, so runs it.
   */
  async function travel(f: Frame, start: FlowNode, via: string[], merged: boolean): Promise<void> {
    let current: FlowNode | undefined = start
    let arrivedBy = via
    let skipMerge = merged
    let step: RunStep | undefined
    try {
      while (current) {
        throwIfStopped(f)
        // Edits made since the path set off for this node apply to it.
        refresh()
        const found = findNode(flow, current.id)
        if (!found) {
          // Deleted on the way.
          endPath(f)
          return
        }
        const node: FlowNode = found
        if (!skipMerge && hasFlowInput(node) && merging.has(node.id)) {
          arrive(f, node, arrivedBy)
          return
        }
        skipMerge = false
        f.at = node.id
        step = startStep(f, node, arrivedBy)
        if (arrivedBy.length > 1) emit({ type: 'update', stepId: step.id, patch: { detail: `${arrivedBy.length} paths met here` } })

        let handle: string | null = null
        let iterations: Frame[] | null = null
        try {
          switch (node.kind) {
            case 'start':
              record(f, node, input)
              handle = 'out'
              break
            case 'segment':
              handle = await runSegment(f, node, step)
              break
            case 'condition':
              handle = runCondition(f, node, step)
              break
            case 'loop': {
              const result = runLoop(f, node, step)
              if (Array.isArray(result)) iterations = result
              else handle = result
              break
            }
            case 'set':
              handle = runSet(f, node, step)
              break
            case 'ask':
              handle = await runAsk(f, node, step)
              break
            case 'recall':
              handle = await runRecall(f, node, step)
              break
            case 'remember':
              handle = runRemember(f, node, step)
              break
            case 'end':
              runEnd(f, node, step)
              break
            default:
              throw new FlowError(`"${label(node)}" is not a step and can't be run.`)
          }
        } catch (error) {
          // A segment with an "On error" path hands the error to it instead of failing the run.
          refresh()
          if (node.kind !== 'segment' || error instanceof StoppedError || f.controller.signal.aborted || !nextEdges(flow, node.id, 'error').length) throw error
          recordError(f, node, (error as Error).message)
          handle = 'error'
          emit({ type: 'update', stepId: step.id, patch: { status: 'error', error: f.lastError ?? undefined, detail: 'Continued on the error path' } })
        }

        // Where it goes next is decided by the connections as they are now.
        refresh()
        if (iterations) {
          // The loop's step finished when its iterations started.
          live.delete(f)
          for (const child of iterations) {
            const next = dispatch(child, node, nextEdges(flow, node.id, 'body'))
            if (next) launch(child, next.node, next.via)
          }
          return
        }
        complete(f, step, { status: step.status === 'running' ? 'done' : step.status, handle: handle ?? undefined })
        if (node.kind === 'end' || node.id === until) {
          // The run is over: stop the other paths.
          live.delete(f)
          outcome ??= { kind: 'end', frame: f }
          all.abort()
          return
        }
        const next = dispatch(f, node, handle ? nextEdges(flow, node.id, handle) : [])
        current = next?.node
        arrivedBy = next?.via ?? []
      }
    } catch (error) {
      if (step?.status === 'running') {
        const stopped = error instanceof StoppedError || f.controller.signal.aborted
        emit({ type: 'update', stepId: step.id, patch: { status: stopped ? 'stopped' : 'error', finishedAt: now(), error: stopped ? undefined : (error as Error).message } })
      }
      throw error
    }
  }

  // ── The run ──────────────────────────────────────────────────────────

  const finish = (status: RunResult['status'], frame: Frame, error?: string): RunResult => {
    signal.removeEventListener('abort', stopAll)
    const persisted: Record<string, string[]> = {}
    for (const node of flow.nodes) {
      if (node.kind === 'memory' && node.memory === 'store' && node.persist) {
        const entries = (frame.memory.get(node.id) ?? []).map(entry => entry.text)
        if (entries.length !== node.entries.length || entries.some((entry, i) => entry !== node.entries[i])) persisted[node.id] = entries
      }
    }
    return {
      status,
      output: frame.last,
      error,
      steps,
      vars: frame.vars,
      nodes: frame.results,
      transcript: frame.transcript,
      memory: persisted,
      ...(until && { reached: outcome?.kind === 'end' && outcome.frame.at === until })
    }
  }

  const starts = flow.nodes.filter(node => node.kind === 'start')
  if (starts.length !== 1) {
    return finish('error', root, starts.length ? 'A flow can only have one Start node.' : 'Add a Start node to say where the run begins.')
  }
  if (until && !leadsOn(starts[0]!.id)) {
    return finish('error', root, 'This segment is never reached from Start.')
  }
  try {
    constants = evaluateConstants(flow, input)
  } catch (error) {
    if (error instanceof ConstantError) return finish('error', root, error.message)
    throw error
  }

  live.add(root)
  launch(root, starts[0]!, [])
  await finished

  const result = outcome
  if (result?.kind === 'error') {
    return finish(signal.aborted ? 'stopped' : 'error', latest ?? root, signal.aborted ? undefined : (result.error as Error).message)
  }
  if (result?.kind === 'end') return finish('done', result.frame)
  if (result?.kind === 'declined' || signal.aborted) return finish('stopped', latest ?? root)
  // No End: what the paths that finished produced, merged.
  const final = ended.length ? mergeFrames(ended.sort(byLineage), true) : latest ?? root
  return finish('done', final)
}
