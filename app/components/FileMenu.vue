<template>
  <UDropdownMenu
    :items="items"
    :content="{ align: 'end' }"
    :ui="{ content: 'w-64' }"
  >
    <UButton
      label="File"
      icon="i-lucide-folder"
      trailing-icon="i-lucide-chevron-down"
      color="neutral"
      variant="outline"
      size="sm"
    />
  </UDropdownMenu>
</template>

<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'

const vault = useVaultStore()
const workspace = useWorkspaceStore()
const openWindow = useOpenWindow()

const exportItems = (ids?: string[]): DropdownMenuItem[] => [
  { label: 'As JSON…', icon: 'i-lucide-file-json', onSelect: () => void vault.exportSessions('json', ids) },
  { label: 'Encrypted (.aienc)…', icon: 'i-lucide-file-lock', onSelect: () => void vault.exportSessions('encrypted', ids) }
]

const items = computed<DropdownMenuItem[][]>(() => {
  const closed = !vault.isOpen
  return [
    [
      { label: 'New workspace…', icon: 'i-lucide-file-plus', onSelect: () => void vault.create() },
      { label: 'Open workspace…', icon: 'i-lucide-folder-open', kbds: ['meta', 'o'], onSelect: () => void vault.open() },
      { label: 'New window', icon: 'i-lucide-app-window', kbds: ['meta', 'shift', 'n'], onSelect: () => void openWindow() }
    ],
    [
      { label: 'Import sessions…', icon: 'i-lucide-file-input', onSelect: () => void vault.importFile() },
      { label: 'Export this session', icon: 'i-lucide-file-output', disabled: closed, children: exportItems([workspace.activeId]) },
      { label: 'Export all sessions', icon: 'i-lucide-files', disabled: closed, children: exportItems() }
    ],
    [
      { label: 'Change password…', icon: 'i-lucide-key-round', disabled: closed, onSelect: () => void vault.changePassword() },
      { label: 'Close workspace', icon: 'i-lucide-lock', disabled: closed, onSelect: () => void vault.close() }
    ]
  ]
})
</script>
