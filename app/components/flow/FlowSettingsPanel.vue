<template>
  <!-- A zoomed-in node's settings column: pinned beside the editor, folded to the edge, or closed
       (the zoomed-in header's settings button opens it again). -->
  <SidePanel
    v-if="settings.nodeSettingsOpen"
    id="node-settings"
    v-model:pinned="settings.nodeSettingsPinned"
    side="right"
    title="Settings"
    icon="i-lucide-sliders-horizontal"
    :default-width="320"
    :min-width="260"
    :max-width="640"
    test-id="node-settings"
  >
    <template #actions>
      <UTooltip text="Hide the settings">
        <UButton
          icon="i-lucide-x"
          color="neutral"
          variant="ghost"
          size="xs"
          aria-label="Close settings"
          data-testid="node-settings-close"
          @click="settings.nodeSettingsOpen = false"
        />
      </UTooltip>
    </template>

    <div class="min-h-0 flex-1 space-y-6 overflow-y-auto bg-elevated/30 p-4">
      <slot />
    </div>
  </SidePanel>
</template>

<script setup lang="ts">
const settings = useSettingsStore()
</script>
