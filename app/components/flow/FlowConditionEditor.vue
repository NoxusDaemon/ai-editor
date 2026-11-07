<template>
  <div class="mx-auto max-w-3xl space-y-6 p-6">
    <FlowSection
      v-if="arriving.length > 1"
      title="Paths arriving here"
      icon="i-lucide-git-compare"
      :description="`${arriving.length} paths lead here. The condition waits for the ones running (see Where paths meet below), then can compare what each produced, as paths.<name>.`"
      data-testid="condition-paths"
    >
      <ul class="divide-y divide-default rounded-lg border border-default text-xs">
        <li
          v-for="path in arriving"
          :key="path.name"
          class="flex flex-wrap items-baseline gap-x-2 gap-y-1 px-3 py-2"
        >
          <code class="font-semibold text-highlighted">paths.{{ path.name }}</code>
          <span class="text-muted">{{ path.node.title || path.node.key }}</span>
          <span class="ms-auto text-dimmed">
            <template v-if="path.fields.length">numbers: <code>{{ path.fields.map(field => `.${field}`).join(' ') }}</code></template>
            <template v-else>{{ path.node.kind === 'segment' ? 'text' : 'its output' }}</template>
          </span>
        </li>
      </ul>

      <div class="flex flex-wrap items-end gap-2">
        <UFormField label="Compare by">
          <USelect
            v-model="compareBy"
            :items="compareItems"
            class="w-52"
            data-testid="compare-by"
          />
        </UFormField>
        <UFormField label="Take the">
          <USelect
            v-model="direction"
            :items="directions"
            class="w-28"
          />
        </UFormField>
        <UButton
          label="Add a case per path"
          icon="i-lucide-list-plus"
          color="neutral"
          variant="outline"
          data-testid="cases-per-path"
          @click="addCasePerPath"
        />
      </div>
      <p class="text-xs text-muted">
        Adds one case for each path, true for the path that wins, so each can be connected onwards.
      </p>

      <ul class="space-y-1 font-mono text-xs text-muted">
        <li>{{ example.compare }}</li>
        <li>{{ example.winner }}</li>
        <li>len(paths.{{ arriving[0]!.name }}) &gt; 200</li>
      </ul>
      <p
        v-if="!hasNumbers"
        class="text-xs text-muted"
      >
        These paths produce text. To compare them on quality, put a segment with <strong>Score each path</strong> just before this condition and compare its <code>bestScore</code>, or give the segments a Structured output with a number.
      </p>
    </FlowSection>

    <FlowSection
      title="Cases"
      icon="i-lucide-split"
      description="Checked from top to bottom; the run takes the first case that is true, or “Else”. Each case is an output on the canvas to connect onwards."
    >
      <div
        v-for="(branch, i) in node.branches"
        :key="branch.id"
        class="flex items-start gap-2 rounded-lg border border-default bg-default p-3"
        data-testid="condition-branch"
      >
        <span class="mt-1.5 w-12 shrink-0 text-xs font-medium text-dimmed">Case {{ i + 1 }}</span>
        <div class="grid min-w-0 flex-1 gap-2 sm:grid-cols-[10rem_1fr]">
          <UInput
            :model-value="branch.label"
            placeholder="Label"
            size="sm"
            @update:model-value="label => patch(i, { label: String(label) })"
          />
          <FlowExpressionInput
            :model-value="branch.expression"
            placeholder="e.g. nodes.classify.output.category == &quot;billing&quot;"
            @update:model-value="expression => patch(i, { expression })"
          />
        </div>
        <UButton
          icon="i-lucide-arrow-up"
          color="neutral"
          variant="ghost"
          size="xs"
          :disabled="i === 0"
          aria-label="Move up"
          @click="move(i, i - 1)"
        />
        <UButton
          icon="i-lucide-trash-2"
          color="error"
          variant="ghost"
          size="xs"
          aria-label="Remove case"
          @click="update(node.branches.filter((_, j) => j !== i))"
        />
      </div>
      <div class="flex items-center gap-3">
        <UButton
          label="Add case"
          icon="i-lucide-plus"
          color="neutral"
          variant="outline"
          size="sm"
          data-testid="add-branch"
          @click="update([...node.branches, { id: createId(), label: '', expression: '' }])"
        />
        <span class="text-xs text-muted">Then: <strong>Else</strong>, when no case is true.</span>
      </div>
    </FlowSection>

    <FlowSection
      title="Examples"
      icon="i-lucide-lightbulb"
    >
      <ul class="space-y-1 font-mono text-xs text-muted">
        <li>nodes.review.output.score &gt;= 8</li>
        <li>nodes.judge.output.bestScore &gt;= 7 (a segment scoring paths)</li>
        <li>nodes.judge.output.best == "skeptic"</li>
        <li>paths.critic.score &gt; paths.fan.score (where paths meet)</li>
        <li>best(paths, "score") == "critic"</li>
        <li>contains(lower(last), "yes")</li>
        <li>vars.state == "done" or nodes.draft.visits &gt;= 3</li>
        <li>len(nodes.extract.output.items) == 0</li>
        <li>matches(input, "^\\d+$")</li>
      </ul>
    </FlowSection>
  </div>
</template>

<script setup lang="ts">
import { createId } from '~/lib/blocks'
import { arrivingPaths } from '~/lib/flow/graph'
import { numberFields } from '~/lib/flow/json-schema'
import { moveItem } from '~/lib/workspace'
import type { ConditionBranch, ConditionNode, FlowNode } from '~/lib/flow/types'

const props = defineProps<{
  sessionId: string
  node: ConditionNode
}>()

const workspace = useWorkspaceStore()

const update = (branches: ConditionBranch[]) => workspace.updateNode(props.sessionId, props.node.id, { branches })
const patch = (index: number, change: Partial<ConditionBranch>) =>
  update(props.node.branches.map((branch, i) => i === index ? { ...branch, ...change } : branch))
const move = (from: number, to: number) => update(moveItem(props.node.branches, from, to))

// ── Comparing the paths that meet here ─────────────────────────────────

/** Number fields of a step's output, to compare paths by. */
function numbersOf(node: FlowNode): string[] {
  if (node.kind !== 'segment') return []
  if (node.score.enabled) return ['bestScore']
  return numberFields(node.schema)
}

const arriving = computed(() => {
  const flow = workspace.findFlow(props.sessionId)
  return flow ? arrivingPaths(flow, props.node.id).map(path => ({ ...path, fields: numbersOf(path.node) })) : []
})

const hasNumbers = computed(() => arriving.value.some(path => path.fields.length))

/** Select items can't have an empty value, so the output itself has a stand-in. */
const OUTPUT = '@output'

const compareItems = computed(() => [
  ...[...new Set(arriving.value.flatMap(path => path.fields))].map(field => ({ label: `.${field}`, value: field })),
  { label: 'The output itself (a number)', value: OUTPUT }
])

const compareBy = ref(OUTPUT)
watch(compareItems, (items) => {
  if (!items.some(item => item.value === compareBy.value)) compareBy.value = items[0]!.value
}, { immediate: true })
watch(hasNumbers, (numbers) => {
  if (numbers && compareBy.value === OUTPUT) compareBy.value = compareItems.value[0]!.value
}, { immediate: true })

const directions = [{ label: 'Highest', value: 'best' }, { label: 'Lowest', value: 'worst' }]
const direction = ref<'best' | 'worst'>('best')

/** `best(paths, "score")`, or `best(paths)` for the outputs themselves. */
const winnerOf = (fn: string) => `${fn}(paths${compareBy.value === OUTPUT ? '' : `, "${compareBy.value}"`})`

function addCasePerPath() {
  const cases = arriving.value.map(path => ({
    id: createId(),
    label: path.node.title.trim() || path.name,
    expression: `${winnerOf(direction.value)} == "${path.name}"`
  }))
  // A fresh condition's single empty case is replaced rather than kept.
  const kept = props.node.branches.filter(branch => branch.label.trim() || branch.expression.trim())
  update([...kept, ...cases])
}

const example = computed(() => {
  const [a, b] = arriving.value
  const field = compareBy.value === OUTPUT ? '' : `.${compareBy.value}`
  return {
    compare: `paths.${a?.name}${field} > paths.${b?.name}${field}`,
    winner: `${winnerOf('best')} == "${a?.name}"`
  }
})
</script>
