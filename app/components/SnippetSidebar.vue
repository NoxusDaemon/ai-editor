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

    <div class="min-h-0 flex-1 overflow-y-auto p-3">
      <p
        v-if="!items.length"
        class="mb-3 text-xs text-dimmed"
      >
        Shared by every session and saved with the workspace. Drag them into any prompt.
      </p>
      <SnippetList
        v-model:items="items"
        :arranging="arranging"
      />
    </div>
  </SidePanel>
</template>

<script setup lang="ts">
import type { SidebarSide } from '~/lib/workspace'
import { BLOCK_META } from '~/utils/blocks'

const props = defineProps<{ side: SidebarSide }>()

const workspace = useWorkspaceStore()
const settings = useSettingsStore()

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
</script>
