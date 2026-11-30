import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import { createBatcher, STREAM_FLUSH_MS } from '~/lib/batch'
import { mergeEntries } from '~/lib/flow/entries'
import { formatValue } from '~/lib/flow/expression'
import { runFlow, type CachedReply, type RunDeps, type RunEvent, type RunResult, type RunSnapshot, type RunStep } from '~/lib/flow/engine'
import type { Flow, StartNode } from '~/lib/flow/types'
import { hasErrors, validateFlow } from '~/lib/flow/validate'
import { errorMessage, useServices } from '~/services/container'
import { useSettingsStore } from './settings'
import { useVaultStore } from './vault'
import { useWorkspaceStore } from './workspace'

export interface FlowRun {
  id: string
  sessionId: string
  /** Set for a run up to a segment (its Send): the segment's id. */
  until?: string
  status: 'running' | 'done' | 'stopped' | 'error'
  input: string
  startedAt: number
  finishedAt?: number
  steps: RunStep[]
  state: RunSnapshot
  output?: unknown
  error?: string
  /** Ask node waiting for an answer. */
  waitingNodeId: string | null
}

/** A saved run, as listed: enough to pick it without loading every step. */
export interface RunSummary {
  id: string
  status: FlowRun['status']
  startedAt: number
  finishedAt?: number
  /** The run's input, shortened. */
  input: string
  /** Its output, shortened. */
  output: string
  steps: number
  /** For a segment's Send: the segment's title. */
  until?: string
}

/** Runs kept per session; older ones are deleted. */
export const RUN_HISTORY_LIMIT = 100

const shorten = (text: string, length = 140) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat
}

export interface NodeRunState {
  status: RunStep['status']
  visits: number
  step: RunStep
}

/** Embedding vectors kept between runs, so unchanged documents aren't embedded again. */
export const EMBEDDING_CACHE_LIMIT = 20_000
/** Replies kept per session, to reuse when a segment's Send runs the steps before it again. */
export const REPLY_CACHE_LIMIT = 200

export interface RunOptions {
  /** Run only as far as this segment, then hand it to `finish` (a segment's Send). */
  until?: string
  finish?: RunDeps['finish']
  /** Also stops the run. */
  signal?: AbortSignal
}

/** Running whole flows: the engine wired to the model server, the Ask dialog, and the run panel's state. */
export const useFlowRunStore = defineStore('flowRun', () => {
  const workspace = useWorkspaceStore()
  const settings = useSettingsStore()

  /** Latest run per session id. Runtime-only state, never persisted. */
  const runs = ref<Record<string, FlowRun>>({})
  const controllers = new Map<string, AbortController>()
  const embeddings = new Map<string, number[]>()
  /** Saved runs per session, newest first, once listed. */
  const history = ref<Record<string, RunSummary[]>>({})
  /** An earlier run being looked at instead of the latest, per session. */
  const viewed = ref<Record<string, FlowRun | null>>({})

  /** The run the panel and canvas show: an earlier one being looked at, or the latest. */
  const displayed = (sessionId: string): FlowRun | undefined => viewed.value[sessionId] ?? runs.value[sessionId]
  /** Replies by everything that was sent, per session. Runtime only. */
  const replies = new Map<string, Map<string, CachedReply>>()

  function replyCache(sessionId: string, reuse: boolean): NonNullable<RunDeps['cache']> {
    let cache = replies.get(sessionId)
    if (!cache) replies.set(sessionId, cache = new Map())
    return {
      ...(reuse && { get: (key: string) => cache.get(key) }),
      set: (key, reply) => {
        cache.delete(key)
        cache.set(key, reply)
        for (const oldest of cache.keys()) {
          if (cache.size <= REPLY_CACHE_LIMIT) break
          cache.delete(oldest)
        }
      }
    }
  }

  const isRunning = (sessionId: string) => runs.value[sessionId]?.status === 'running'

  /**
   * Each node's latest step in the session's last run. A node that is running in
   * one Parallel branch shows as running even if it has since started in another.
   */
  function nodeStates(sessionId: string): Map<string, NodeRunState> {
    const states = new Map<string, NodeRunState>()
    for (const step of displayed(sessionId)?.steps ?? []) {
      const previous = states.get(step.nodeId)
      const shown = previous?.status === 'running' && step.status !== 'running' ? previous.step : step
      states.set(step.nodeId, { status: shown.status, visits: (previous?.visits ?? 0) + 1, step: shown })
    }
    return states
  }

  /** Embeds texts, reusing vectors from earlier runs and test searches. */
  async function embed(model: string, texts: string[], signal?: AbortSignal): Promise<number[][]> {
    const key = (text: string) => `${model}\u0000${text}`
    const missing = [...new Set(texts.filter(text => !embeddings.has(key(text))))]
    if (missing.length) {
      const vectors = await useServices().llm.embed(model, missing, signal)
      missing.forEach((text, i) => embeddings.set(key(text), vectors[i]!))
      for (const oldest of embeddings.keys()) {
        if (embeddings.size <= EMBEDDING_CACHE_LIMIT) break
        embeddings.delete(oldest)
      }
    }
    return texts.map(text => embeddings.get(key(text))!)
  }

  /**
   * Runs the session's flow from its Start node, or only up to a segment. A
   * run up to a segment reuses replies from earlier runs for steps sent exactly
   * the same thing. Returns `null` if it couldn't start.
   */
  async function run(sessionId: string, options: RunOptions = {}): Promise<RunResult | null> {
    const session = workspace.findSession(sessionId)
    if (!session || isRunning(sessionId)) return null
    const { llm, dialogs } = useServices()

    const issues = validateFlow(session.flow)
    if (hasErrors(issues)) {
      const errors = issues.filter(issue => issue.severity === 'error')
      dialogs.notify({
        title: errors.length === 1 ? 'Fix 1 problem before running' : `Fix ${errors.length} problems before running`,
        description: errors[0]!.message,
        color: 'error'
      })
      return null
    }

    // The run works on copies: a step reads the flow as it is when the step starts,
    // so edits made meanwhile apply to every step not yet run (or segment not yet sent).
    const copy = (): Flow => JSON.parse(JSON.stringify(workspace.findSession(sessionId)?.flow ?? session.flow))
    const flow = copy()
    let latestCopy = flow
    let edited = false
    const stopWatching = watch(() => workspace.findSession(sessionId)?.flow, () => {
      edited = true
    }, { deep: true, flush: 'sync' })
    const latest = () => {
      if (edited) {
        edited = false
        latestCopy = copy()
      }
      return latestCopy
    }
    const input = flow.nodes.find((node): node is StartNode => node.kind === 'start')?.input ?? ''
    const controller = new AbortController()
    const stopRun = () => controller.abort()
    options.signal?.addEventListener('abort', stopRun)
    if (options.signal?.aborted) controller.abort()
    controllers.set(sessionId, controller)
    viewed.value[sessionId] = null
    runs.value[sessionId] = {
      id: crypto.randomUUID(),
      sessionId,
      ...(options.until && { until: options.until }),
      status: 'running',
      input,
      startedAt: Date.now(),
      steps: [],
      state: { vars: {}, nodes: {}, transcript: [] },
      waitingNodeId: null
    }
    const current = runs.value[sessionId]!

    // Streamed text is buffered and written to the steps every STREAM_FLUSH_MS.
    const pending = new Map<string, { text: string, reasoning: string }>()
    const batcher = createBatcher(() => {
      for (const [id, delta] of pending) {
        const step = current.steps[Number(id)]
        if (!step) continue
        step.text = (step.text ?? '') + delta.text
        step.reasoning = (step.reasoning ?? '') + delta.reasoning
      }
      pending.clear()
    }, STREAM_FLUSH_MS)

    const onEvent = (event: RunEvent) => {
      switch (event.type) {
        case 'step':
          batcher.flush()
          current.steps.push(event.step)
          break
        case 'delta': {
          if (event.reset) {
            batcher.flush()
            const step = current.steps[Number(event.stepId)]
            if (step) Object.assign(step, { text: '', reasoning: '' })
            break
          }
          const buffered = pending.get(event.stepId) ?? { text: '', reasoning: '' }
          buffered.text += event.text ?? ''
          buffered.reasoning += event.reasoning ?? ''
          pending.set(event.stepId, buffered)
          batcher.schedule()
          break
        }
        case 'update': {
          batcher.flush()
          const step = current.steps[Number(event.stepId)]
          if (step) Object.assign(step, event.patch)
          break
        }
        case 'state':
          current.state = event.state
          break
      }
    }

    const deps: RunDeps = {
      generate: call => llm.generate(call),
      embed,
      ask: async ({ nodeId, title, prompt, signal }) => {
        current.waitingNodeId = nodeId
        try {
          return await dialogs.prompt({ title, description: prompt || undefined, submitLabel: 'Continue', signal })
        } finally {
          current.waitingNodeId = null
        }
      },
      onEvent,
      cache: replyCache(sessionId, !!options.until),
      ...(options.finish && { finish: options.finish })
    }

    let result: RunResult | null = null
    try {
      result = await runFlow({ flow, latest, model: session.model, input, signal: controller.signal, ...(options.until && { until: options.until }) }, deps)
      batcher.flush()
      Object.assign(current, {
        status: result.status,
        output: result.output,
        error: result.error,
        state: { vars: result.vars, nodes: result.nodes, transcript: result.transcript }
      })
      // Only what the run changed is applied, so entries edited by hand while it ran are kept.
      const merged = Object.fromEntries(Object.entries(result.memory).map(([id, ran]) => {
        const base = flow.nodes.find(node => node.id === id && node.kind === 'memory')
        const now = workspace.findNode(sessionId, id, 'memory')?.entries ?? []
        return [id, mergeEntries(base?.kind === 'memory' ? base.entries : [], ran, now)]
      }))
      if (Object.keys(merged).length) workspace.saveMemoryEntries(sessionId, merged)
      if (result.status === 'error') dialogs.notify({ title: 'Run failed', description: result.error, color: 'error' })
      if (result.status === 'done' && session.model) settings.defaultModel = session.model
    } catch (error) {
      batcher.flush()
      current.status = 'error'
      current.error = errorMessage(error)
      dialogs.notify({ title: 'Run failed', description: current.error, color: 'error' })
    } finally {
      stopWatching()
      current.finishedAt = Date.now()
      controllers.delete(sessionId)
      options.signal?.removeEventListener('abort', stopRun)
    }
    void save(current, options.until ? workspace.findNode(sessionId, options.until)?.title : undefined)
    return result
  }

  // ── Saved runs ───────────────────────────────────────────────────────

  async function loadHistory(sessionId: string): Promise<RunSummary[]> {
    const vault = useVaultStore()
    if (!vault.isOpen) return history.value[sessionId] ?? []
    try {
      const rows = await useServices().vault.runs(sessionId)
      history.value[sessionId] = rows.flatMap((row) => {
        try {
          return [{ ...JSON.parse(row.summary) as Omit<RunSummary, 'id'>, id: row.id }]
        } catch {
          return []
        }
      })
    } catch (error) {
      useServices().dialogs.notify({ title: 'Could not list the saved runs', description: errorMessage(error), color: 'error' })
    }
    return history.value[sessionId] ?? []
  }

  /** Keeps a finished run in the workspace, encrypted with it, dropping the oldest beyond the limit. */
  async function save(run: FlowRun, untilTitle?: string) {
    const vault = useVaultStore()
    if (!vault.isOpen) return
    const known = history.value[run.sessionId] ?? await loadHistory(run.sessionId)
    const summary: RunSummary = {
      id: run.id,
      status: run.status,
      startedAt: run.startedAt,
      ...(run.finishedAt && { finishedAt: run.finishedAt }),
      input: shorten(run.input),
      output: shorten(run.error ?? formatValue(run.output)),
      steps: run.steps.length,
      ...(untilTitle && { until: untilTitle })
    }
    const list = [summary, ...known.filter(item => item.id !== run.id)]
    history.value[run.sessionId] = list.slice(0, RUN_HISTORY_LIMIT)
    const { id: _id, ...stored } = summary
    await vault.write([
      { op: 'putRun', id: run.id, sessionId: run.sessionId, startedAt: run.startedAt, summary: JSON.stringify(stored), data: JSON.stringify(run) },
      ...list.slice(RUN_HISTORY_LIMIT).map(old => ({ op: 'deleteRun' as const, id: old.id }))
    ])
  }

  /** Shows a saved run instead of the latest; the latest's own id goes back to it. */
  async function showRun(sessionId: string, id: string | null) {
    if (!id || id === runs.value[sessionId]?.id) {
      viewed.value[sessionId] = null
      return
    }
    try {
      const data = await useServices().vault.run(id)
      if (!data) throw new Error('It is no longer in the workspace.')
      // A run copied from another workspace has its own id and session there.
      viewed.value[sessionId] = { ...JSON.parse(data) as FlowRun, id, sessionId, waitingNodeId: null }
    } catch (error) {
      useServices().dialogs.notify({ title: 'Could not open the run', description: errorMessage(error), color: 'error' })
    }
  }

  async function deleteRun(sessionId: string, id: string) {
    history.value[sessionId] = (history.value[sessionId] ?? []).filter(item => item.id !== id)
    if (viewed.value[sessionId]?.id === id) viewed.value[sessionId] = null
    if (runs.value[sessionId]?.id === id && !isRunning(sessionId)) clear(sessionId)
    await useVaultStore().write([{ op: 'deleteRun', id }])
  }

  function stop(sessionId: string) {
    controllers.get(sessionId)?.abort()
  }

  function toggle(sessionId: string) {
    if (isRunning(sessionId)) stop(sessionId)
    else void run(sessionId)
  }

  /** Stops showing the latest run (it stays in the saved runs). */
  function clear(sessionId: string) {
    if (!isRunning(sessionId)) runs.value = Object.fromEntries(Object.entries(runs.value).filter(([id]) => id !== sessionId))
    viewed.value[sessionId] = null
  }

  // A different server may have different embedding models.
  watch(() => settings.server, () => embeddings.clear())

  // Another window showing the workspace saved or deleted a run: list it here too.
  useVaultStore().onRunsChanged((sessionId) => {
    if (history.value[sessionId]) void loadHistory(sessionId)
  })

  // Archiving or deleting a session, or opening another file, stops its run.
  watch(() => workspace.openSessions.map(s => s.id), (ids) => {
    const open = new Set(ids)
    for (const [id, controller] of controllers) {
      if (!open.has(id)) controller.abort()
    }
  })

  // An archived session keeps its latest run and replies for when it is opened again.
  watch(() => workspace.sessions.map(s => s.id), (ids) => {
    const alive = new Set(ids)
    runs.value = Object.fromEntries(Object.entries(runs.value).filter(([id]) => alive.has(id)))
    for (const id of replies.keys()) if (!alive.has(id)) replies.delete(id)
  })

  /** Sessions whose latest saved run has been looked for since the workspace opened. */
  const restored = new Set<string>()

  /** Shows a session's latest saved run, so its results are there without running it again. */
  async function restoreLatest(sessionId: string) {
    try {
      const [latest] = await loadHistory(sessionId)
      if (!latest || runs.value[sessionId]) return
      const data = await useServices().vault.run(latest.id)
      // A run started meanwhile is newer.
      if (!data || runs.value[sessionId]) return
      runs.value[sessionId] = { ...JSON.parse(data) as FlowRun, id: latest.id, sessionId, waitingNodeId: null }
    } catch {
      // Not worth a message: the run can still be picked from the list, which reports problems.
    }
  }

  // Another workspace has other runs. Each session shows its latest saved run once it is shown.
  watch(() => [useVaultStore().file, workspace.activeId] as const, ([file, sessionId], previous) => {
    if (previous && previous[0] !== file) {
      history.value = {}
      viewed.value = {}
      restored.clear()
    }
    if (!file || !sessionId || restored.has(sessionId) || runs.value[sessionId]) return
    restored.add(sessionId)
    void restoreLatest(sessionId)
  }, { immediate: true })

  return { runs, history, viewed, displayed, isRunning, nodeStates, embed, run, stop, toggle, clear, loadHistory, showRun, deleteRun }
})
