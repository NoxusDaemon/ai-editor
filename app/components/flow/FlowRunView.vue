<template>
  <div
    class="flex min-h-0 flex-1 flex-col"
    data-testid="run-view"
  >
    <div
      class="flex shrink-0 flex-wrap items-center gap-2 border-b border-default px-3 py-2"
      :class="{ 'mx-auto w-full max-w-5xl': full }"
    >
      <UIcon
        :name="statusIcon"
        class="size-4 shrink-0"
        :class="[statusTone, { 'animate-spin': run?.status === 'running' }]"
      />
      <span class="text-sm font-semibold text-highlighted">{{ statusLabel }}</span>
      <span
        v-if="run"
        class="text-xs text-muted tabular-nums"
      >{{ run.steps.length }} step{{ run.steps.length === 1 ? '' : 's' }}{{ duration ? ` · ${duration}` : '' }}</span>

      <div class="ms-auto flex items-center gap-1">
        <USelectMenu
          :model-value="run?.id"
          :items="historyItems"
          value-key="value"
          :search-input="false"
          size="xs"
          class="w-44"
          :ui="{ content: 'min-w-80' }"
          placeholder="Saved runs"
          data-testid="run-history"
          @update:open="open => open && flowRun.loadHistory(sessionId)"
          @update:model-value="id => flowRun.showRun(sessionId, id as string)"
        >
          <template #item-label="{ item }">
            <span class="block truncate">{{ item.label }}</span>
            <span class="block truncate text-xs text-dimmed">{{ item.description }}</span>
          </template>
        </USelectMenu>
        <UTooltip
          v-if="viewing"
          text="Back to the latest run"
        >
          <UButton
            icon="i-lucide-undo-2"
            color="neutral"
            variant="ghost"
            size="xs"
            aria-label="Back to the latest run"
            @click="flowRun.showRun(sessionId, null)"
          />
        </UTooltip>
        <UTooltip
          v-if="run && run.status !== 'running'"
          text="Delete this run from the workspace"
        >
          <UButton
            icon="i-lucide-trash-2"
            color="neutral"
            variant="ghost"
            size="xs"
            aria-label="Delete this run"
            data-testid="delete-run"
            @click="flowRun.deleteRun(sessionId, run.id)"
          />
        </UTooltip>
      </div>
    </div>

    <UEmpty
      v-if="!run"
      icon="i-lucide-workflow"
      title="No run yet"
      description="Press Run to go through the flow from Start, or Send in a segment. Each step shows here: what was sent, what came back, and which way the run went. Every run is kept in the workspace."
      variant="naked"
      class="py-16"
    />

    <template v-else>
      <p
        v-if="viewing"
        class="mx-3 mt-3 rounded bg-elevated px-2 py-1.5 text-xs text-muted"
        :class="{ 'mx-auto w-full max-w-5xl': full }"
      >
        A saved run from {{ new Date(run.startedAt).toLocaleString() }}{{ run.input ? `, input: ${run.input}` : '' }}
      </p>
      <p
        v-if="run.error"
        class="mx-3 mt-3 rounded bg-error/10 px-2 py-1.5 text-xs whitespace-pre-wrap text-error"
      >
        {{ run.error }}
      </p>
      <UTabs
        v-model="tab"
        :items="tabs"
        variant="link"
        size="sm"
        class="min-h-0 flex-1"
        :ui="{
          list: full ? 'mx-auto w-full max-w-5xl px-3' : 'px-3',
          content: 'min-h-0 flex-1 overflow-y-auto px-3 pb-6'
        }"
      >
        <template #steps>
          <ol
            class="space-y-1.5 pt-2"
            :class="{ 'mx-auto max-w-5xl': full }"
          >
            <li
              v-for="step in run.steps"
              :key="step.id"
              class="rounded-lg border border-default"
              :class="{ 'border-info': step.status === 'running', 'border-error/60': step.status === 'error', 'border-s-2 border-s-violet-500/50': step.branch }"
              :style="step.branch ? { marginInlineStart: `${step.branch.split(' › ').length * 12}px` } : undefined"
            >
              <button
                type="button"
                class="flex w-full items-center gap-2 px-2.5 py-2 text-left"
                @click="toggle(step.id)"
              >
                <UIcon
                  :name="NODE_META[step.kind].icon"
                  class="size-4 shrink-0"
                  :class="NODE_META[step.kind].tone"
                />
                <span class="min-w-0 flex-1">
                  <span class="block truncate text-sm font-medium text-default">{{ step.title }}<span
                    v-if="step.visit > 1"
                    class="text-dimmed"
                  > ×{{ step.visit }}</span><UBadge
                    v-if="step.cached"
                    label="Reused"
                    color="neutral"
                    variant="subtle"
                    size="sm"
                    class="ms-2"
                  /></span>
                  <span
                    v-if="step.branch && step.branch !== step.title"
                    class="block truncate text-[11px] text-violet-500 dark:text-violet-400"
                  >{{ step.branch }}</span>
                  <span
                    v-if="!isOpen(step) && summaryOf(step)"
                    class="block truncate text-xs text-muted"
                  >{{ summaryOf(step) }}</span>
                </span>
                <UIcon
                  v-if="step.status === 'running'"
                  name="i-lucide-loader-circle"
                  class="size-3.5 shrink-0 animate-spin text-info"
                />
                <UIcon
                  v-else-if="step.status === 'error'"
                  name="i-lucide-circle-x"
                  class="size-3.5 shrink-0 text-error"
                />
                <UTooltip
                  v-if="!viewing"
                  text="Show on the canvas"
                >
                  <UButton
                    icon="i-lucide-locate-fixed"
                    color="neutral"
                    variant="ghost"
                    size="xs"
                    aria-label="Show on the canvas"
                    @click.stop="reveal(step.nodeId)"
                  />
                </UTooltip>
              </button>
              <div
                v-if="isOpen(step)"
                class="border-t border-default p-2.5"
              >
                <FlowStepDetails :step="step" />
              </div>
            </li>
          </ol>
        </template>

        <template #conversation>
          <div
            class="space-y-2 pt-2"
            :class="{ 'mx-auto max-w-4xl': full }"
          >
            <p
              v-if="!run.state.transcript.length"
              class="text-xs text-dimmed"
            >
              Nothing in the conversation yet. Setup-only segments don't add to it.
            </p>
            <FlowMessage
              v-for="(message, i) in run.state.transcript"
              :key="i"
              :role="message.role"
              :text="message.content"
            >
              <template #meta>
                {{ titleOf(message.nodeId) }}
              </template>
            </FlowMessage>
          </div>
        </template>

        <template #variables>
          <div
            class="space-y-3 pt-2 text-xs"
            :class="{ 'mx-auto max-w-5xl': full }"
          >
            <div>
              <p class="mb-1 font-medium text-dimmed uppercase">
                vars
              </p>
              <FlowValueTree
                :value="run.state.vars"
                class="rounded bg-elevated/50 p-1"
              />
            </div>
            <div>
              <p class="mb-1 font-medium text-dimmed uppercase">
                nodes
              </p>
              <FlowValueTree
                :value="nodeOutputs"
                class="rounded bg-elevated/50 p-1"
              />
            </div>
          </div>
        </template>

        <template #output>
          <div
            class="pt-2"
            :class="{ 'mx-auto max-w-4xl': full }"
          >
            <FlowMessage
              v-if="run.status !== 'running'"
              role="assistant"
              :text="formatValue(run.output) || '(empty)'"
              data-testid="run-output"
            >
              <template #meta>
                Output of the run
              </template>
            </FlowMessage>
            <p
              v-else
              class="text-xs text-dimmed"
            >
              Still running…
            </p>
          </div>
        </template>
      </UTabs>
    </template>
  </div>
</template>

<script setup lang="ts">
import type { TabsItem } from '@nuxt/ui'
import type { RunStep } from '~/lib/flow/engine'
import { formatValue } from '~/lib/flow/expression'
import { NODE_META } from '~/utils/nodes'

const props = defineProps<{
  sessionId: string
  /** Shown full-size over the canvas rather than in the side panel. */
  full?: boolean
}>()

const flowRun = useFlowRunStore()
const workspace = useWorkspaceStore()
const view = useFlowViewStore()

const run = computed(() => flowRun.displayed(props.sessionId))
const viewing = computed(() => !!flowRun.viewed[props.sessionId])
const tab = ref('steps')
const open = ref(new Set<string>())

const tabs: TabsItem[] = [
  { label: 'Steps', value: 'steps', slot: 'steps' },
  { label: 'Conversation', value: 'conversation', slot: 'conversation' },
  { label: 'Variables', value: 'variables', slot: 'variables' },
  { label: 'Output', value: 'output', slot: 'output' }
]

const STATUS_WORDS = { running: 'Running', done: 'Finished', stopped: 'Stopped', error: 'Failed' } as const

const historyItems = computed(() => {
  const saved = flowRun.history[props.sessionId] ?? []
  const latest = flowRun.runs[props.sessionId]
  const items = saved.map(item => ({
    value: item.id,
    label: `${new Date(item.startedAt).toLocaleString()} · ${STATUS_WORDS[item.status]}`,
    description: item.until ? `Send: ${item.until}` : item.input ? `Input: ${item.input}` : item.output || `${item.steps} steps`
  }))
  if (latest && !saved.some(item => item.id === latest.id)) {
    items.unshift({ value: latest.id, label: `${new Date(latest.startedAt).toLocaleString()} · ${STATUS_WORDS[latest.status]}`, description: 'The latest run' })
  }
  return items
})

onMounted(() => void flowRun.loadHistory(props.sessionId))

watch(() => run.value?.status, (status, before) => {
  if (status === 'done' && before === 'running') tab.value = 'output'
  if (status === 'running') {
    tab.value = 'steps'
    open.value = new Set()
  }
})

/** Full-size, every step is open; in the panel, the ones clicked and the one running. */
const isOpen = (step: RunStep) => props.full || open.value.has(step.id) || step.status === 'running'

function toggle(id: string) {
  const next = new Set(open.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  open.value = next
}

function reveal(nodeId: string) {
  view.runMaximized = false
  view.revealNode(props.sessionId, nodeId)
}

const titleOf = (nodeId: string) => workspace.findNode(props.sessionId, nodeId)?.title ?? ''

const nodeOutputs = computed(() => Object.fromEntries(Object.entries(run.value?.state.nodes ?? {}).map(([key, result]) => [key, result.output])))

function summaryOf(step: RunStep) {
  if (step.error) return step.error
  if (step.detail) return step.detail
  if (step.status === 'running' && step.text) return step.text.slice(-120)
  const output = formatValue(step.output).replace(/\s+/g, ' ')
  return output.length > 120 ? `${output.slice(0, 119)}…` : output
}

const statusLabel = computed(() => {
  if (!run.value) return 'Run'
  if (run.value.waitingNodeId) return 'Waiting for you'
  return STATUS_WORDS[run.value.status]
})

const statusIcon = computed(() => {
  switch (run.value?.status) {
    case 'running': return 'i-lucide-loader-circle'
    case 'done': return 'i-lucide-circle-check'
    case 'error': return 'i-lucide-circle-x'
    case 'stopped': return 'i-lucide-circle-stop'
    default: return 'i-lucide-workflow'
  }
})

const statusTone = computed(() => ({ running: 'text-info', done: 'text-success', error: 'text-error', stopped: 'text-muted' })[run.value?.status ?? 'stopped'] ?? 'text-muted')

const duration = computed(() => {
  if (!run.value?.finishedAt) return ''
  const ms = run.value.finishedAt - run.value.startedAt
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`
})
</script>
