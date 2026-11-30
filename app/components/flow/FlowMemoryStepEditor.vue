<template>
  <div class="mx-auto max-w-3xl space-y-6 p-6">
    <FlowSection
      :title="node.kind === 'recall' ? 'Read from' : 'Write to'"
      icon="i-lucide-database"
      :description="node.kind === 'recall'
        ? 'Reads entries from a store memory as a step: its output is the list of entries found, for conditions, placeholders or later segments.'
        : 'Writes to a store memory as a step. Entries are kept between runs if the memory keeps them.'"
    >
      <USelect
        :model-value="node.memoryId || undefined"
        :items="stores"
        placeholder="Choose a store memory"
        class="w-full sm:w-80"
        data-testid="memory-step-store"
        @update:model-value="memoryId => update({ memoryId: String(memoryId) })"
      />
      <p
        v-if="!stores.length"
        class="text-xs text-dimmed"
      >
        Add a Memory node of type “Store” first.
      </p>
    </FlowSection>

    <FlowSection
      v-if="node.kind === 'recall'"
      title="What to recall"
      icon="i-lucide-search"
    >
      <URadioGroup
        :model-value="node.mode"
        :items="recallModes"
        orientation="horizontal"
        variant="card"
        @update:model-value="mode => update({ mode: mode as RecallMode })"
      />
      <UFormField
        v-if="node.mode !== 'recent'"
        label="Look for"
        help="Placeholders work here. If it comes out empty, the latest entries are read instead."
      >
        <FlowTemplateInput
          :model-value="node.query"
          :rows="1"
          mono
          @update:model-value="query => update({ query })"
        />
      </UFormField>
      <UFormField
        v-if="node.mode === 'semantic'"
        label="Embedding model"
      >
        <UInput
          :model-value="node.embeddingModel"
          placeholder="e.g. text-embedding-nomic-embed-text-v1.5"
          class="w-full"
          @update:model-value="embeddingModel => update({ embeddingModel: String(embeddingModel).trim() })"
        />
      </UFormField>
      <div class="grid gap-3 sm:grid-cols-2">
        <UFormField label="At most">
          <UInput
            type="number"
            :min="1"
            :model-value="node.limit"
            class="w-28"
            @update:model-value="value => update({ limit: Math.max(1, Math.round(Number(value) || 1)) })"
          />
        </UFormField>
        <UFormField
          label="Save as variable"
          :error="node.saveAs && !KEY_PATTERN.test(node.saveAs) ? 'Use letters, digits and _.' : undefined"
        >
          <UInput
            :model-value="node.saveAs"
            placeholder="e.g. facts"
            class="w-full"
            :ui="{ base: 'font-mono text-xs' }"
            @update:model-value="saveAs => update({ saveAs: String(saveAs).trim() })"
          />
        </UFormField>
      </div>
      <p class="text-xs text-muted">
        Output: <code v-text="`{{nodes.${node.key}.output}}`" /> (a list), or <code v-text="`{{join(nodes.${node.key}.output, &quot;\n&quot;)}}`" /> as text.
      </p>
    </FlowSection>

    <FlowSection
      v-else
      title="What to remember"
      icon="i-lucide-pencil-line"
    >
      <URadioGroup
        :model-value="node.mode"
        :items="rememberModes"
        orientation="horizontal"
        variant="card"
        @update:model-value="mode => update({ mode: mode as RememberMode })"
      />
      <UFormField
        :label="node.mode === 'forget' ? 'Forget entries that mention' : 'Entry'"
        :help="node.mode === 'forget' ? 'Case doesn’t matter. Placeholders work here.' : 'Placeholders work here, e.g. {{last}} or {{nodes.extract.output.fact}}.'"
      >
        <FlowTemplateInput
          :model-value="node.text"
          :rows="3"
          @update:model-value="text => update({ text })"
        />
      </UFormField>
    </FlowSection>
  </div>
</template>

<script setup lang="ts">
import { KEY_PATTERN } from '~/lib/flow/graph'
import type { RecallMode, RecallNode, RememberMode, RememberNode } from '~/lib/flow/types'

const props = defineProps<{
  sessionId: string
  node: RecallNode | RememberNode
}>()

const workspace = useWorkspaceStore()

const update = (patch: Partial<Omit<RecallNode, 'kind'>> | Partial<Omit<RememberNode, 'kind'>>) => workspace.updateNode(props.sessionId, props.node.id, patch as never)

const stores = computed(() => (workspace.findFlow(props.sessionId)?.nodes ?? [])
  .filter(node => node.kind === 'memory' && node.memory === 'store')
  .map(node => ({ label: node.title, value: node.id })))

const recallModes = [
  { label: 'Latest', value: 'recent', description: 'the newest entries' },
  { label: 'Keyword', value: 'keyword', description: 'entries sharing words with the query (BM25)' },
  { label: 'Semantic', value: 'semantic', description: 'entries closest in meaning (embeddings)' }
]

const rememberModes = [
  { label: 'Add', value: 'add', description: 'a new entry' },
  { label: 'Replace all', value: 'replace', description: 'with this one entry' },
  { label: 'Forget', value: 'forget', description: 'entries that mention it' }
]
</script>
