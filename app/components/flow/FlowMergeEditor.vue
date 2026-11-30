<template>
  <FlowSection
    title="Where paths meet"
    icon="i-lucide-git-merge"
    :description="incoming > 1
      ? `${incoming} connections lead here. Paths running at the same time wait for each other here and carry on as one; a path that went another way (another case of a condition, say) isn't waited for.`
      : 'Only one connection leads here. Connect more paths to this step to merge, compare or score them.'"
  >
    <URadioGroup
      :model-value="node.merge.wait"
      :items="waits"
      :orientation="narrow ? 'vertical' : 'horizontal'"
      variant="card"
      data-testid="merge-wait"
      @update:model-value="wait => update({ wait: wait as MergeWait })"
    />
    <USwitch
      :model-value="node.merge.keepMessages"
      label="Keep each path's messages in the conversation"
      description="One path after another, in the order of their first steps on the canvas (top to bottom). Off: the conversation carries on from before the paths split."
      data-testid="merge-keep-messages"
      @update:model-value="keepMessages => update({ keepMessages })"
    />

    <template v-if="segment">
      <USwitch
        :model-value="segment.score.enabled"
        label="Score each path"
        description="The model gives every path's output a score and a reason, instead of a free reply. Say what to score on in this segment's messages, then add a Condition after it."
        data-testid="merge-score"
        @update:model-value="enabled => updateScore({ enabled })"
      />
      <div
        v-if="segment.score.enabled"
        class="space-y-3 rounded-md border border-default bg-elevated/40 p-3"
        data-testid="merge-score-settings"
      >
        <div class="flex items-end gap-2">
          <UFormField
            label="From"
            :error="rangeError"
          >
            <UInput
              type="number"
              :model-value="segment.score.min"
              class="w-20"
              data-testid="score-min"
              @update:model-value="value => setBound('min', value)"
            />
          </UFormField>
          <UFormField label="To">
            <UInput
              type="number"
              :model-value="segment.score.max"
              class="w-20"
              data-testid="score-max"
              @update:model-value="value => setBound('max', value)"
            />
          </UFormField>
          <span class="pb-2 text-xs text-muted">worst to best</span>
        </div>
        <div class="space-y-1 text-xs text-muted">
          <p>
            Each path is scored under the key of the step it came from<span v-if="pathNames.length">: <code>{{ pathNames.join(', ') }}</code></span>. For a condition next:
          </p>
          <ul class="space-y-1">
            <li><code>{{ out }}.bestScore &gt;= {{ suggestedThreshold }}</code> the top score</li>
            <li><code>{{ out }}.best == "{{ pathNames[0] ?? 'key' }}"</code> which path won</li>
            <li><code>{{ out }}.scores.{{ pathNames[0] ?? 'key' }}</code> one path's score</li>
            <li><code>{{ out }}.bestOutput</code> what the best path produced; <code>.reasons</code>, <code>.ranking</code> too</li>
          </ul>
        </div>
      </div>
      <USwitch
        v-else
        :model-value="segment.showInputs"
        label="Show the paths' outputs to the model"
        description="Adds a message just before this segment's own, listing what each path produced, so it can compare, rank or pick from them."
        data-testid="merge-show-inputs"
        @update:model-value="showInputs => workspace.updateNode(sessionId, node.id, { showInputs })"
      />
    </template>

    <ul class="space-y-1 text-xs text-muted">
      <li><code v-text="'{{inputs}}'" /> a list of what each path brought, in order; <code v-text="'{{join(inputs, &quot;\n\n&quot;)}}'" /> as text</li>
      <li><code v-text="`{{paths.${pathNames[0] ?? 'key'}}}`" /> one path's output, by the key of the step it came from<span v-if="pathNames.length > 1"> (<code>{{ pathNames.join(', ') }}</code>)</span></li>
      <li><code v-text="`{{nodes.${node.key}.inputs}}`" /> the list, for later steps</li>
      <li><code v-text="'{{nodes.<key>.output}}'" /> any step on any of the paths, by its key</li>
      <li>If two paths set the same variable, the later path wins.</li>
    </ul>
  </FlowSection>
</template>

<script setup lang="ts">
import { arrivingPaths } from '~/lib/flow/graph'
import type { MergeSettings, MergeWait, ScoreSettings, StepNode } from '~/lib/flow/types'

const props = defineProps<{
  sessionId: string
  node: StepNode
  incoming: number
  /** In a side column: options stacked rather than side by side. */
  narrow?: boolean
}>()

const workspace = useWorkspaceStore()

const update = (patch: Partial<MergeSettings>) =>
  workspace.updateNode(props.sessionId, props.node.id, { merge: { ...props.node.merge, ...patch } })

/** The node, when it is a segment (only segments score paths). */
const segment = computed(() => props.node.kind === 'segment' ? props.node : null)

function updateScore(patch: Partial<ScoreSettings>) {
  if (segment.value) workspace.updateNode(props.sessionId, props.node.id, { score: { ...segment.value.score, ...patch } })
}

/** Sets the lowest or highest score, ignoring what isn't a number (e.g. a half-typed "-"). */
function setBound(bound: 'min' | 'max', value: unknown) {
  const number = Math.round(Number(value))
  if (Number.isFinite(number) && String(value).trim()) updateScore({ [bound]: number })
}

const waits = [
  { label: 'Wait for all', value: 'all', description: 'every path that can still get here' },
  { label: 'Take the first', value: 'first', description: 'go on with the first to arrive and stop the others' }
]

const out = computed(() => `nodes.${props.node.key}.output`)

/** The names paths will be scored by, from the steps connected to this one. */
const pathNames = computed(() => {
  const flow = workspace.findFlow(props.sessionId)
  return flow ? arrivingPaths(flow, props.node.id).map(path => path.name) : []
})

const rangeError = computed(() => segment.value && segment.value.score.min >= segment.value.score.max ? 'Must be below “To”' : undefined)

const suggestedThreshold = computed(() => {
  const { min, max } = segment.value?.score ?? { min: 1, max: 10 }
  return Math.round(min + (max - min) * 0.7)
})
</script>
