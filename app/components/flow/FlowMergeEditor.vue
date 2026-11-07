<template>
  <div class="mx-auto max-w-3xl px-6 pb-6">
    <FlowSection
      title="Where paths meet"
      icon="i-lucide-git-merge"
      :description="`${incoming} connections lead here. Paths running at the same time wait for each other here and carry on as one; a path that went another way (another case of a condition, say) isn't waited for.`"
    >
      <URadioGroup
        :model-value="node.merge.wait"
        :items="waits"
        orientation="horizontal"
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
      <USwitch
        v-if="node.kind === 'segment'"
        :model-value="node.showInputs"
        label="Show the paths' outputs to the model"
        description="Adds a message just before this segment's own, listing what each path produced, so it can compare, rank or pick from them."
        data-testid="merge-show-inputs"
        @update:model-value="showInputs => workspace.updateNode(sessionId, node.id, { showInputs })"
      />
      <ul class="space-y-1 text-xs text-muted">
        <li><code v-text="'{{inputs}}'" /> a list of what each path brought, in order; <code v-text="'{{join(inputs, &quot;\n\n&quot;)}}'" /> as text</li>
        <li><code v-text="`{{nodes.${node.key}.inputs}}`" /> the same list, for later steps</li>
        <li><code v-text="'{{nodes.<key>.output}}'" /> any step on any of the paths, by its key</li>
        <li>If two paths set the same variable, the later path wins.</li>
      </ul>
    </FlowSection>
  </div>
</template>

<script setup lang="ts">
import type { MergeSettings, MergeWait, StepNode } from '~/lib/flow/types'

const props = defineProps<{
  sessionId: string
  node: StepNode
  incoming: number
}>()

const workspace = useWorkspaceStore()

const update = (patch: Partial<MergeSettings>) =>
  workspace.updateNode(props.sessionId, props.node.id, { merge: { ...props.node.merge, ...patch } })

const waits = [
  { label: 'Wait for all', value: 'all', description: 'every path that can still get here' },
  { label: 'Take the first', value: 'first', description: 'go on with the first to arrive and stop the others' }
]
</script>
