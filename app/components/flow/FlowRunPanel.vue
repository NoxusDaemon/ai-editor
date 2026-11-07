<template>
  <SidePanel
    id="run"
    v-model:pinned="settings.runPanelPinned"
    side="right"
    title="Run"
    icon="i-lucide-workflow"
    :default-width="416"
    :min-width="280"
    :max-width="1100"
    test-id="run-panel"
  >
    <template #actions>
      <UTooltip text="Open full-size">
        <UButton
          icon="i-lucide-maximize-2"
          color="neutral"
          variant="ghost"
          size="xs"
          aria-label="Open the run full-size"
          data-testid="maximize-run"
          @click="view.runMaximized = true"
        />
      </UTooltip>
      <UTooltip text="Hide the run">
        <UButton
          icon="i-lucide-x"
          color="neutral"
          variant="ghost"
          size="xs"
          aria-label="Close run panel"
          @click="view.runPanelOpen = false"
        />
      </UTooltip>
    </template>

    <FlowRunView :session-id="sessionId" />
  </SidePanel>
</template>

<script setup lang="ts">
defineProps<{ sessionId: string }>()

const settings = useSettingsStore()
const view = useFlowViewStore()
</script>
