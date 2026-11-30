<template>
  <!-- Lists and objects fold; the top level starts open. -->
  <details
    v-if="children"
    :open="depth < 1"
    class="group/tree"
    data-testid="value-tree"
  >
    <summary class="flex cursor-pointer list-none items-baseline gap-1.5 rounded px-1 py-0.5 hover:bg-elevated">
      <UIcon
        name="i-lucide-chevron-right"
        class="size-3 shrink-0 self-center text-dimmed transition-transform group-open/tree:rotate-90"
      />
      <span
        v-if="name !== undefined"
        class="font-medium text-highlighted"
      >{{ name }}</span>
      <span class="text-dimmed">{{ size }}</span>
    </summary>
    <div class="ms-2 border-s border-default ps-2">
      <FlowValueTree
        v-for="[key, child] in children"
        :key="key"
        :name="key"
        :value="child"
        :depth="depth + 1"
      />
      <p
        v-if="!children.length"
        class="px-1 text-dimmed"
      >
        empty
      </p>
    </div>
  </details>
  <div
    v-else
    class="flex gap-1.5 px-1 py-0.5 ps-5.5"
  >
    <span
      v-if="name !== undefined"
      class="shrink-0 font-medium text-highlighted"
    >{{ name }}:</span>
    <span
      class="min-w-0 break-words whitespace-pre-wrap"
      :class="typeof value === 'string' ? 'text-default' : 'text-primary'"
    >{{ scalar }}</span>
  </div>
</template>

<script setup lang="ts">
const props = withDefaults(defineProps<{
  value: unknown
  name?: string
  depth?: number
}>(), { name: undefined, depth: 0 })

const children = computed<[string, unknown][] | null>(() => {
  const { value } = props
  if (Array.isArray(value)) return value.map((item, i) => [String(i), item])
  if (typeof value === 'object' && value !== null) return Object.entries(value)
  return null
})

/** `[3]` for a list of three, `{2}` for an object with two fields. */
const size = computed(() => {
  const n = children.value?.length ?? 0
  return Array.isArray(props.value) ? `[${n}]` : `{${n}}`
})

const scalar = computed(() => {
  const { value } = props
  if (value === null || value === undefined) return '—'
  if (typeof value === 'string') return value === '' ? '""' : value
  return String(value)
})
</script>
