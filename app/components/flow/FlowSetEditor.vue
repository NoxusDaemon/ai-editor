<template>
  <div class="mx-auto max-w-3xl space-y-6 p-6">
    <URadioGroup
      :model-value="node.constant ? 'constants' : 'step'"
      :items="modes"
      orientation="horizontal"
      variant="card"
      data-testid="set-mode"
      @update:model-value="mode => setConstant(mode === 'constants')"
    />

    <FlowSection
      v-if="node.constant"
      title="Constants"
      icon="i-lucide-pin"
      description="Worked out before the run starts and the same all through it, so every segment and node can use them as const.<name>. This node isn't connected to anything. A value is text, so no quotes are needed; a value that is just a number is a number, and {{ }} gives any other value or one worked out from {{input}} or the constants above."
    >
      <div
        v-for="(assignment, i) in node.assignments"
        :key="assignment.id"
        class="flex items-start gap-2"
        data-testid="assignment"
      >
        <UInput
          :model-value="assignment.name"
          placeholder="name"
          size="sm"
          class="w-40 shrink-0"
          :color="assignment.name && !KEY_PATTERN.test(assignment.name) ? 'error' : 'neutral'"
          :ui="{ base: 'font-mono text-xs' }"
          @update:model-value="name => patch(i, { name: String(name).trim() })"
        />
        <span class="mt-1.5 text-muted">=</span>
        <div class="min-w-0 flex-1 space-y-1">
          <UTextarea
            :model-value="assignment.expression"
            placeholder="e.g. Reply in British English."
            :rows="1"
            autoresize
            :maxrows="12"
            size="sm"
            class="w-full"
            :color="problems[i] ? 'error' : 'neutral'"
            :highlight="!!problems[i]"
            data-testid="constant-value"
            @update:model-value="text => patch(i, { expression: String(text) })"
          />
          <p
            v-if="problems[i]"
            class="text-xs text-error"
          >
            {{ problems[i] }}
          </p>
          <p
            v-else-if="assignment.name && KEY_PATTERN.test(assignment.name)"
            class="text-xs text-dimmed"
          >
            <code v-text="`{{const.${assignment.name}}}`" />
          </p>
        </div>
        <UButton
          icon="i-lucide-trash-2"
          color="error"
          variant="ghost"
          size="xs"
          aria-label="Remove constant"
          @click="update(node.assignments.filter((_, j) => j !== i))"
        />
      </div>
      <UButton
        label="Add constant"
        icon="i-lucide-plus"
        color="neutral"
        variant="outline"
        size="sm"
        data-testid="add-assignment"
        @click="update([...node.assignments, { id: createId(), name: '', expression: '' }])"
      />
    </FlowSection>

    <FlowSection
      v-else
      title="Variables"
      icon="i-lucide-variable"
      description="Set when the run gets here. Each value is an expression, worked out in order, so later ones can use earlier ones. Read them anywhere as vars.<name> — use them as the state of a state machine, counters, or lists you build up."
    >
      <div
        v-for="(assignment, i) in node.assignments"
        :key="assignment.id"
        class="flex items-start gap-2"
        data-testid="assignment"
      >
        <UInput
          :model-value="assignment.name"
          placeholder="name"
          size="sm"
          class="w-40 shrink-0"
          :color="assignment.name && !KEY_PATTERN.test(assignment.name) ? 'error' : 'neutral'"
          :ui="{ base: 'font-mono text-xs' }"
          @update:model-value="name => patch(i, { name: String(name).trim() })"
        />
        <span class="mt-1.5 text-muted">=</span>
        <FlowExpressionInput
          :model-value="assignment.expression"
          placeholder="e.g. vars.tries + 1"
          class="flex-1"
          @update:model-value="expression => patch(i, { expression })"
        />
        <UButton
          icon="i-lucide-trash-2"
          color="error"
          variant="ghost"
          size="xs"
          aria-label="Remove variable"
          @click="update(node.assignments.filter((_, j) => j !== i))"
        />
      </div>
      <UButton
        label="Add variable"
        icon="i-lucide-plus"
        color="neutral"
        variant="outline"
        size="sm"
        data-testid="add-assignment"
        @click="update([...node.assignments, { id: createId(), name: '', expression: '' }])"
      />
    </FlowSection>

    <FlowSection
      title="Examples"
      icon="i-lucide-lightbulb"
    >
      <ul
        v-if="node.constant"
        class="space-y-1 font-mono text-xs text-muted"
      >
        <li
          v-for="example in CONSTANT_EXAMPLES"
          :key="example"
          v-text="example"
        />
      </ul>
      <ul
        v-else
        class="space-y-1 font-mono text-xs text-muted"
      >
        <li>state = "review"</li>
        <li>tries = default(vars.tries, 0) + 1</li>
        <li>notes = append(vars.notes, nodes.critique.output.feedback)</li>
        <li>summary = { title: nodes.title.text, words: len(split(last, " ")) }</li>
      </ul>
    </FlowSection>
  </div>
</template>

<script setup lang="ts">
import { createId } from '~/lib/blocks'
import { toConstantText, toExpression } from '~/lib/flow/constants'
import { KEY_PATTERN } from '~/lib/flow/graph'
import { checkTemplate } from '~/lib/flow/template'
import { DEFAULT_TITLES, type Assignment, type SetNode } from '~/lib/flow/types'

const props = defineProps<{
  sessionId: string
  node: SetNode
}>()

const workspace = useWorkspaceStore()

const update = (assignments: Assignment[]) => workspace.updateNode(props.sessionId, props.node.id, { assignments })
const patch = (index: number, change: Partial<Assignment>) =>
  update(props.node.assignments.map((a, i) => i === index ? { ...a, ...change } : a))

const modes = [
  { label: 'Variables', value: 'step', description: 'A step: sets vars.<name> when the run gets here' },
  { label: 'Constants', value: 'constants', description: 'Not connected: const.<name>, the same everywhere, all run long' }
]

const CONSTANTS_TITLE = 'Constants'

const CONSTANT_EXAMPLES = [
  'tone = Friendly, plain words, no jargon.',
  'max_words = 120',
  'colours = {{["red", "green", "blue"]}}',
  'topic = {{upper(input)}}',
  'Then: “Write in this tone: {{const.tone}}” in a segment, or const.max_words > 100 in a condition.'
]

/** Switches mode, turning each value into the other kind (expression ↔ text) and the default title with it. */
function setConstant(constant: boolean) {
  if (constant === props.node.constant) return
  const title = props.node.title.trim()
  workspace.updateNode(props.sessionId, props.node.id, {
    constant,
    assignments: props.node.assignments.map(a => ({ ...a, expression: constant ? toConstantText(a.expression) : toExpression(a.expression) })),
    ...(constant && title === DEFAULT_TITLES.set && { title: CONSTANTS_TITLE }),
    ...(!constant && title === CONSTANTS_TITLE && { title: DEFAULT_TITLES.set })
  })
}

/** Placeholder problems in each constant's text. */
const problems = computed(() => props.node.assignments.map(a => props.node.constant ? checkTemplate(a.expression)[0] ?? null : null))
</script>
