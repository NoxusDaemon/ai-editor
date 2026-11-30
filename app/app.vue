<template>
  <UApp
    :toaster="{ position: 'bottom-right', ui: { viewport: 'bottom-16' } }"
    :tooltip="{ delayDuration: 400 }"
  >
    <div class="flex h-dvh flex-col overflow-hidden">
      <AppHeader />
      <template v-if="vault.isOpen">
        <SessionTabs />
        <div class="relative flex min-h-0 flex-1 overflow-hidden">
          <SnippetSidebar side="left" />
          <FlowView
            :key="workspace.activeSession.id"
            :session="workspace.activeSession"
            class="min-w-0 flex-1"
          />
          <SnippetSidebar side="right" />
        </div>
      </template>
      <WelcomeScreen
        v-else
        class="min-h-0 flex-1"
      />
    </div>
    <FileDropOverlay @drop="file => vault.openDropped(file)" />
  </UApp>
</template>

<script setup lang="ts">
const workspace = useWorkspaceStore()
const vault = useVaultStore()

useAppShortcuts()
useWindowGuard()
</script>
