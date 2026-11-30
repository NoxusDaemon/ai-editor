import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import { createBatcher, STREAM_FLUSH_MS } from '~/lib/batch'
import type { RecalledContext } from '~/lib/flow/context'
import { assembleMessages, type PreparedSegment } from '~/lib/flow/engine'
import { renderTemplate } from '~/lib/flow/template'
import { hasPrompt, planGeneration, shownVersion, versionCount, versionFields, type ContinueFrom, type Session } from '~/lib/workspace'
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
  /** The block's version receiving it, from 0, and how many versions the block had then. */
  version: number
  versions: number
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
   * block from a point in its text or its reasoning instead, replacing what came
   * after it; the reply then goes into a new version of the block, which keeps
   * the text as it was. The reply's reasoning streams into the block with it.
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
    // Regenerating, or continuing from the caret, keeps the reply as it was: the new one is another
    // version of the block. Either that, or trimming the reply, is an edit of its own, so it can be undone.
    const before = versionFields(target)
    if (plan.newVersion) workspace.newVersion(sessionId, segmentId, target.id, plan.prefill, plan.reasoning)
    else if (target.content !== plan.prefill || (target.reasoning ?? '') !== plan.reasoning) {
      workspace.updateMessage(sessionId, segmentId, target.id, { content: plan.prefill, reasoning: plan.reasoning })
    }

    const controller = new AbortController()
    controllers.set(segmentId, controller)
    runs.value[segmentId] = {
      status: 'running',
      sessionId,
      blockId: target.id,
      version: shownVersion(target),
      versions: versionCount(target),
      startedAt: Date.now()
    }
    const run = runs.value[segmentId]!
    // The new version is the last undo step for now: undoing it takes the step count below this.
    const step = plan.newVersion ? workspace.historyStep(sessionId) : 0
    /**
     * Whether the version the reply goes into is still there, shown or not: the
     * block has as many versions as it had (deleting one, which isn't offered
     * while running, or another window could change that and move it), and the
     * new version hasn't been undone.
     */
    const receiving = () => {
      const block = workspace.findBlock(sessionId, segmentId, target.id, 'message')
      return !!block && versionCount(block) === run.versions && workspace.historyStep(sessionId) >= step
    }
    // Deleting the block mid-stream cancels the run, and so does undoing back past the version it writes.
    const stopWatching = watch(receiving, (still) => {
      if (!still) controller.abort()
    }, { flush: 'sync' })

    let text = ''
    let reasoning = ''
    let model = ''
    /** The reply's reasoning so far: what was kept, carried on by the model, or with any it wrote after it. */
    const reasoningSoFar = () => plan.thinking
      ? plan.reasoning + reasoning
      : [plan.reasoning, reasoning.trimStart()].filter(Boolean).join('\n\n')
    const batcher = createBatcher(() => {
      if (!receiving()) return
      workspace.streamMessage(sessionId, segmentId, target.id, { content: plan.prefill + text, reasoning: reasoningSoFar() }, run.version)
    }, STREAM_FLUSH_MS)

    /** The segment's turn in the run: its own messages up to the reply, after what the run gives it. */
    const finish = async (prepared: PreparedSegment, signal: AbortSignal, stream: (delta: { text?: string, reasoning?: string }) => void) => {
      run.recalled = prepared.recalled
      const own = plan.messages.map(message => ({ ...message, content: renderTemplate(message.content, prepared.scope) }))
      const { temperature, maxTokens } = prepared.settings
      model = prepared.settings.model
      // The run panel shows the reply too, e.g. full-size while it is written.
      if (plan.reasoning) stream({ reasoning: plan.reasoning })
      if (plan.prefill) stream({ text: plan.prefill })
      run.stats = await llm.generate({
        model,
        messages: assembleMessages(prepared, own),
        ...(temperature !== null && { temperature }),
        ...(maxTokens !== null && { maxTokens }),
        ...(plan.prefill && { prefill: plan.prefill }),
        ...(plan.reasoning && { reasoning: plan.reasoning, thinking: plan.thinking }),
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
      stopWatching()
      run.finishedAt = Date.now()
      controllers.delete(segmentId)
      // Reasoning stopped part-way is kept, to be carried on with Send.
      const wrote = text !== '' || reasoning !== ''
      if (created && !wrote) workspace.removeBlock(sessionId, segmentId, target.id)
      // A new version nothing was written into goes away; if it was shown, the reply from before shows again.
      else if (plan.newVersion && !wrote && receiving()) workspace.dropNewVersion(sessionId, segmentId, target.id, before)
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
