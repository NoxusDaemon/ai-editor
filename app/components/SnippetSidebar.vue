<template>
  <SidePanel
    :id="`snippets-${side}`"
    v-model:pinned="pinned"
    :side="side"
    title="Snippets"
    :icon="BLOCK_META.snippets.icon"
    :default-width="256"
    :max-width="600"
    :test-id="`sidebar-${side}`"
  >
    <template #actions>
      <UTooltip
        text="Reorder snippets and sections"
        :disabled="arranging"
      >
        <UButton
          icon="i-lucide-arrow-down-up"
          :label="arranging ? 'Done' : undefined"
          :color="arranging ? 'primary' : 'neutral'"
          :variant="arranging ? 'soft' : 'ghost'"
          size="xs"
          :aria-pressed="arranging"
          aria-label="Arrange snippets"
          data-testid="arrange-snippets"
          @click="arranging = !arranging"
        />
      </UTooltip>
    </template>

    <!-- Text dragged here (from a prompt, a reply, another app) becomes a snippet. -->
    <div
      class="min-h-0 flex-1 overflow-y-auto p-3 transition-colors"
      :class="{ 'bg-primary/5 outline-2 -outline-offset-4 outline-dashed outline-primary/50': dropping }"
      data-testid="snippet-drop"
      @dragenter="onDragOver"
      @dragover="onDragOver"
      @dragleave="onDragLeave"
      @drop="onDrop"
    >
      <p
        v-if="!items.length"
        class="mb-3 text-xs text-dimmed"
      >
        Shared by every session and saved with the workspace. Drag them into any prompt, or drag text here to make one.
      </p>
      <SnippetList
        v-model:items="items"
        :arranging="arranging"
        :menu-for="item => snippetItems(side, item.id)"
      />
    </div>
  </SidePanel>
</template>

<script setup lang="ts">
import { useEventListener } from '@vueuse/core'
import { createSnippet } from '~/lib/blocks'
import type { SidebarSide } from '~/lib/workspace'
import { BLOCK_META } from '~/utils/blocks'

const props = defineProps<{ side: SidebarSide }>()

const workspace = useWorkspaceStore()
const settings = useSettingsStore()
const { snippetItems } = useTransferMenu()

const items = computed({
  get: () => workspace.sidebars[props.side],
  set: value => workspace.setSidebar(props.side, value)
})

const pinned = computed({
  get: () => settings.pinnedSidebars[props.side],
  set: (value) => {
    settings.pinnedSidebars = { ...settings.pinnedSidebars, [props.side]: value }
  }
})
const arranging = ref(false)

const dropping = ref(false)
/** Snippets dragged out of this list are being placed into a prompt, not copied back here. */
let draggingOwn = false
useEventListener(document, 'dragstart', (event: DragEvent) => {
  draggingOwn = !!(event.target instanceof Element && event.target.closest(`[data-testid="sidebar-${props.side}"] [data-testid=snippet]`))
})
useEventListener(document, 'dragend', () => {
  draggingOwn = false
})

/** Plain text only: files dropped on the window open or import them instead. */
const carriesText = (event: DragEvent) => {
  const types = [...event.dataTransfer?.types ?? []]
  return !draggingOwn && !arranging.value && types.includes('text/plain') && !types.includes('Files')
}

function onDragOver(event: DragEvent) {
  if (!carriesText(event)) return
  event.preventDefault()
  event.dataTransfer!.dropEffect = 'copy'
  dropping.value = true
}

function onDragLeave(event: DragEvent) {
  // Moving over a child fires dragleave on the parent too.
  if (!(event.currentTarget as Element).contains(event.relatedTarget as Node | null)) dropping.value = false
}

function onDrop(event: DragEvent) {
  dropping.value = false
  if (!carriesText(event)) return
  event.preventDefault()
  const text = event.dataTransfer!.getData('text/plain').trim()
  if (!text || items.value.some(item => item.kind === 'snippet' && item.text === text)) return
  items.value = [...items.value, createSnippet(text)]
}
</script>
