<template>
  <header class="flex h-12 shrink-0 items-center gap-3 border-b border-default px-3">
    <div class="flex items-center gap-2">
      <UIcon
        name="i-lucide-sparkles"
        class="size-5 text-primary"
      />
      <span class="hidden font-semibold text-highlighted sm:inline">AI Editor</span>
    </div>

    <USeparator
      orientation="vertical"
      class="h-5"
    />

    <div
      class="flex min-w-0 flex-1 items-center gap-2 text-sm"
      data-testid="document-status"
    >
      <template v-if="vault.isOpen">
        <UIcon
          name="i-lucide-file-lock"
          class="size-4 shrink-0 text-primary"
        />
        <span
          class="truncate font-medium"
          :title="vault.file?.path"
        >{{ vault.fileName }}</span>
        <UTooltip :text="statusTooltip">
          <span
            class="flex shrink-0 items-center gap-1.5 text-xs"
            :class="vault.status === 'error' ? 'text-error' : 'text-muted'"
          >
            <UIcon
              :name="statusIcon"
              class="size-3.5"
              :class="{ 'animate-spin': vault.status === 'saving' }"
            />
            <span class="hidden sm:inline">{{ statusLabel }}</span>
          </span>
        </UTooltip>
      </template>
      <span
        v-else
        class="text-muted"
      >No workspace open</span>
    </div>

    <div class="flex items-center gap-1.5">
      <FileMenu />
      <SettingsPopover />
      <UColorModeButton
        color="neutral"
        variant="ghost"
      />
    </div>
  </header>
</template>

<script setup lang="ts">
const vault = useVaultStore()

const statusLabel = computed(() => ({ saving: 'Saving…', error: 'Not saved', idle: 'Saved' })[vault.status])
const statusIcon = computed(() => ({ saving: 'i-lucide-loader-circle', error: 'i-lucide-circle-alert', idle: 'i-lucide-check' })[vault.status])

const statusTooltip = computed(() => {
  if (vault.status === 'error') return `${vault.lastError ?? 'Writing failed'}. Trying again shortly.`
  const when = vault.lastSavedAt ? ` Last write at ${vault.lastSavedAt.toLocaleTimeString()}.` : ''
  return `Every change is written to the encrypted file as you make it.${when}`
})
</script>
