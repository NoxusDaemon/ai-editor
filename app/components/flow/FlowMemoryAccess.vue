<template>
  <UFormField
    label="Store memories"
    help="Reads: its entries go into this segment's prompt. Writes: this segment's output is added to it as an entry. Recall and Remember steps read and write memory as steps of their own."
  >
    <ul
      v-if="rows.length"
      class="divide-y divide-default rounded-lg border border-default"
      data-testid="memory-access"
    >
      <li
        v-for="row in rows"
        :key="row.store.id"
        class="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2 text-sm"
      >
        <span class="flex min-w-0 flex-1 items-center gap-2">
          <UIcon
            name="i-lucide-database"
            class="size-4 shrink-0 text-secondary"
          />
          <span class="truncate font-medium">{{ row.store.title }}</span>
        </span>
        <UTooltip
          :text="row.inherited ? 'Read through a group this segment is in' : ''"
          :disabled="!row.inherited"
        >
          <USwitch
            :model-value="row.reads"
            :disabled="row.inherited"
            label="Reads"
            size="sm"
            :data-testid="`reads-${row.store.key}`"
            @update:model-value="reads => setReads(row.store.id, reads)"
          />
        </UTooltip>
        <USwitch
          :model-value="row.writes"
          label="Writes"
          size="sm"
          :data-testid="`writes-${row.store.key}`"
          @update:model-value="writes => setWrites(row.store.id, writes)"
        />
      </li>
    </ul>
    <p
      v-else
      class="text-xs text-dimmed"
    >
      Add a Memory node of type “Store” to keep facts between segments and runs.
    </p>
  </UFormField>
</template>

<script setup lang="ts">
import { contextSources, isContextEdge } from '~/lib/flow/graph'
import type { MemoryNode, SegmentNode } from '~/lib/flow/types'

const props = defineProps<{
  sessionId: string
  node: SegmentNode
}>()

const workspace = useWorkspaceStore()
const flow = computed(() => workspace.findFlow(props.sessionId))

const rows = computed(() => {
  const current = flow.value
  if (!current) return []
  const sources = contextSources(current, props.node)
  return current.nodes
    .filter((node): node is MemoryNode => node.kind === 'memory' && node.memory === 'store')
    .map((store) => {
      const edge = current.edges.find(e => e.source === store.id && e.target === props.node.id && isContextEdge(e))
      const reads = sources.includes(store)
      return { store, edge, reads, inherited: reads && !edge, writes: props.node.memoryWrites.includes(store.id) }
    })
})

function setReads(storeId: string, reads: boolean) {
  const row = rows.value.find(r => r.store.id === storeId)
  if (!row || row.inherited) return
  if (reads && !row.edge) workspace.connect(props.sessionId, { source: storeId, sourceHandle: 'ctx', target: props.node.id })
  if (!reads && row.edge) workspace.removeEdges(props.sessionId, [row.edge.id])
}

function setWrites(storeId: string, writes: boolean) {
  const others = props.node.memoryWrites.filter(id => id !== storeId)
  workspace.updateNode(props.sessionId, props.node.id, { memoryWrites: writes ? [...others, storeId] : others })
}
</script>
