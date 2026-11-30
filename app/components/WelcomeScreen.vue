<template>
  <main class="flex items-center justify-center overflow-y-auto p-6">
    <div class="w-full max-w-md space-y-6 text-center">
      <div class="space-y-2">
        <UIcon
          name="i-lucide-lock-keyhole"
          class="size-10 text-primary"
        />
        <h1 class="text-xl font-semibold text-highlighted">
          Open a workspace
        </h1>
        <p class="text-sm text-muted">
          A workspace is one encrypted file holding your sessions, their runs and memory.
          AI Editor doesn't remember where it is, so open or drop it each time you start.
        </p>
      </div>

      <div
        v-if="vault.others.length"
        class="space-y-2 rounded-xl border border-default p-3 text-start"
        data-testid="open-elsewhere"
      >
        <p class="text-xs text-muted">
          Already open in another window, so no password is needed:
        </p>
        <UButton
          v-for="other in vault.others"
          :key="other.path"
          :label="other.name"
          :title="other.path"
          icon="i-lucide-lock-keyhole-open"
          color="neutral"
          variant="soft"
          block
          class="justify-start"
          :disabled="vault.busy"
          data-testid="open-shared"
          @click="vault.openShared(other)"
        />
      </div>

      <div class="flex flex-col gap-2">
        <UButton
          label="Open workspace…"
          icon="i-lucide-folder-open"
          size="lg"
          block
          :loading="vault.busy"
          data-testid="welcome-open"
          @click="vault.open()"
        />
        <UButton
          label="New workspace…"
          icon="i-lucide-file-plus"
          color="neutral"
          variant="outline"
          size="lg"
          block
          :disabled="vault.busy"
          data-testid="welcome-create"
          @click="vault.create()"
        />
        <UButton
          label="Import an exported file…"
          icon="i-lucide-file-input"
          color="neutral"
          variant="ghost"
          block
          :disabled="vault.busy"
          @click="vault.importFile()"
        />
      </div>

      <div class="rounded-xl border-2 border-dashed border-default px-4 py-6 text-sm text-dimmed">
        <UIcon
          name="i-lucide-file-down"
          class="mb-1 size-6"
        />
        <p>Or drop a workspace (.aivault) here, or an exported file (.json, .aienc) to import it.</p>
      </div>
    </div>
  </main>
</template>

<script setup lang="ts">
const vault = useVaultStore()
</script>
