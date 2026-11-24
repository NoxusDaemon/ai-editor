import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import { createBatcher, STREAM_FLUSH_MS } from '~/lib/batch'
import type { RecalledContext } from '~/lib/flow/context'
import { assembleMessages, type PreparedSegment } from '~/lib/flow/engine'
import { renderTemplate } from '~/lib/flow/template'
import { hasPrompt, planGeneration, type ContinueFrom, type Session } from '~/lib/workspace'
import { errorMessage, useServices } from '~/services/container'
import type { GenerateStats, ModelOption } from '~/services/llm'
import { useFlowRunStore } from './flowRun'
import { useSettingsStore } from './settings'
import { useWorkspaceStore } from './workspace'

export interface GenerationRun {
  status: 'running' | 'done' | 'stopped' | 'error'
  sessionId: string
  /** Assistant block receiving the reply. */
  blockId: string
  /** Model "thinking" output; shown live but never saved or sent back. */
  reasoning: string
  startedAt: number
  finishedAt?: number
  stats?: GenerateStats
  error?: string
  /** Memory and knowledge put into the prompt. */
  recalled?: RecalledContext[]
}

/**
 * A segment's Send: runs the flow up to the segment, so it gets exactly what a
 * run gives it (the conversation so far as its "Sees" setting allows, what the
 * paths that meet there produced, variables, memory and knowledge, inherited
 * settings), then streams its reply into its blocks as the classic editor did.
 * Steps before it reuse their replies from earlier runs when they are sent
 * exactly the same thing, so only what changed is generated again.
 * Also owns the model lists. Running whole flows is `flowRun`.
 */
export const useGenerationStore = defineStore('generation', () => {
  const workspace = useWorkspaceStore()
  const settings = useSettingsStore()
  const flowRun = useFlowRunStore()

  /** Latest run per segment id. Runtime-only state, never persisted. */
  const runs = ref<Record<string, GenerationRun>>({})
  const controllers = new Map<string, AbortController>()

  const models = ref<ModelOption[]>([])
  const embeddingModels = ref<ModelOption[]>([])
  const modelsStatus = ref<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const modelsError = ref<string | null>(null)

  const isRunning = (segmentId: string) => runs.value[segmentId]?.status === 'running'
  const isSessionBusy = (sessionId: string) =>
    Object.values(runs.value).some(run => run.sessionId === sessionId && run.status === 'running')

  async function loadModels() {
    if (modelsStatus.value === 'loading') return
    modelsStatus.value = 'loading'
    try {
      const { llm } = useServices()
      const [chat, embedding] = await Promise.all([llm.listModels('llm'), llm.listModels('embedding').catch(() => [])])
      models.value = chat
      embeddingModels.value = embedding
      modelsError.value = null
      modelsStatus.value = 'ready'
    } catch (error) {
      modelsError.value = `Could not list ${settings.serverName}'s models. ${errorMessage(error)}`
      modelsStatus.value = 'error'
    }
  }

  /**
   * Streams a reply into the segment: into its trailing assistant block (carrying
   * on any text already there), or a new one. `from` carries on an assistant
   * block from a point in its text instead, replacing what came after it.
   */
  async function send(sessionId: string, segmentId: string, from?: ContinueFrom) {
    const session = workspace.findSession(sessionId)
    const segment = workspace.findSegment(sessionId, segmentId)
    if (!session || !segment || isRunning(segmentId)) return
    const { llm, dialogs } = useServices()
    if (flowRun.isRunning(sessionId)) {
      dialogs.notify({ title: 'The flow is running', description: 'Stop it, or wait for it to finish, before sending a segment.', color: 'warning' })
      return
    }

    const plan = planGeneration(segment.blocks, from)
    if (!hasPrompt(plan)) {
      dialogs.notify({ title: 'Nothing to send', description: 'Write a system or user message first.', color: 'warning' })
      return
    }

    const created = plan.targetBlockId === null
    const target = created
      ? workspace.addBlock(sessionId, segmentId, 'assistant')
      : workspace.findBlock(sessionId, segmentId, plan.targetBlockId!, 'message')
    if (target?.kind !== 'message') return
    // Cutting the reply at the caret (or clearing it to regenerate) is an edit of its own, so it can be undone.
    if (target.content !== plan.prefill) workspace.updateMessage(sessionId, segmentId, target.id, { content: plan.prefill })

    const controller = new AbortController()
    controllers.set(segmentId, controller)
    runs.value[segmentId] = { status: 'running', sessionId, blockId: target.id, reasoning: '', startedAt: Date.now() }
    const run = runs.value[segmentId]!

    let text = ''
    let reasoning = ''
    let model = ''
    const batcher = createBatcher(() => {
      // Deleting the block mid-stream cancels the run.
      if (!workspace.findBlock(sessionId, segmentId, target.id, 'message')) return controller.abort()
      workspace.streamMessage(sessionId, segmentId, target.id, plan.prefill + text)
      run.reasoning = reasoning
    }, STREAM_FLUSH_MS)

    /** The segment's turn in the run: its own messages up to the reply, after what the run gives it. */
    const finish = async (prepared: PreparedSegment, signal: AbortSignal, stream: (delta: { text?: string, reasoning?: string }) => void) => {
      run.recalled = prepared.recalled
      const own = plan.messages.map(message => ({ ...message, content: renderTemplate(message.content, prepared.scope) }))
      const { temperature, maxTokens } = prepared.settings
      model = prepared.settings.model
      // The run panel shows the reply too, e.g. full-size while it is written.
      if (plan.prefill) stream({ text: plan.prefill })
      run.stats = await llm.generate({
        model,
        messages: assembleMessages(prepared, own),
        ...(temperature !== null && { temperature }),
        ...(maxTokens !== null && { maxTokens }),
        ...(plan.prefill && { prefill: plan.prefill }),
        signal,
        onText: (delta) => {
          text += delta
          stream({ text: delta })
          batcher.schedule()
        },
        onReasoning: (delta) => {
          reasoning += delta
          stream({ reasoning: delta })
          batcher.schedule()
        }
      })
      batcher.flush()
      return { text: plan.prefill + text, stats: run.stats }
    }

    try {
      const result = await flowRun.run(sessionId, { until: segmentId, finish, signal: controller.signal })
      batcher.flush()
      if (!result) {
        run.status = 'error'
        run.error = 'The flow could not run.'
      } else if (controller.signal.aborted || result.status === 'stopped' || run.stats?.stopReason === 'userStopped') {
        run.status = 'stopped'
      } else if (result.status === 'error') {
        run.status = 'error'
        run.error = result.error
      } else if (!result.reached) {
        run.status = 'error'
        run.error = 'The run went another way before reaching this segment.'
        dialogs.notify({ title: 'This segment wasn\'t reached', description: `${run.error} Check the conditions on the way here.`, color: 'warning' })
      } else {
        run.status = 'done'
        if (model) settings.defaultModel = model
      }
    } catch (error) {
      batcher.flush()
      run.status = 'error'
      run.error = errorMessage(error)
      dialogs.notify({ title: 'Generation failed', description: run.error, color: 'error' })
    } finally {
      run.finishedAt = Date.now()
      controllers.delete(segmentId)
      if (created && text === '') workspace.removeBlock(sessionId, segmentId, target.id)
    }
  }

  function stop(segmentId: string) {
    controllers.get(segmentId)?.abort()
  }

  function toggle(sessionId: string, segmentId: string) {
    if (isRunning(segmentId)) stop(segmentId)
    else void send(sessionId, segmentId)
  }

  // A different server has different models.
  watch(() => settings.server, () => {
    models.value = []
    embeddingModels.value = []
    modelsError.value = null
    modelsStatus.value = 'idle'
  })

  const segmentIds = (sessions: Session[]) => sessions.flatMap(s => s.flow.nodes.filter(n => n.kind === 'segment').map(n => n.id))

  // Archiving or deleting a session, deleting a segment or opening another file cancels its generation.
  watch(() => segmentIds(workspace.openSessions), (ids) => {
    const open = new Set(ids)
    for (const [id, controller] of controllers) {
      if (!open.has(id)) controller.abort()
    }
  })

  // An archived session's replies stay, with their stats, for when it is opened again.
  watch(() => segmentIds(workspace.sessions), (ids) => {
    const alive = new Set(ids)
    runs.value = Object.fromEntries(Object.entries(runs.value).filter(([id]) => alive.has(id)))
  })

  return { runs, models, embeddingModels, modelsStatus, modelsError, isRunning, isSessionBusy, loadModels, send, stop, toggle }
})
