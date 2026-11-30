<template>
  <div
    class="rounded-lg border border-l-4 border-default bg-default"
    :class="BLOCK_META[role].accent"
  >
    <p class="flex items-center gap-1.5 px-3 pt-2 text-xs font-medium text-dimmed">
      <UIcon
        :name="BLOCK_META[role].icon"
        class="size-3.5"
      />
      {{ BLOCK_META[role].label }}
      <span
        v-if="$slots.meta"
        class="ms-auto min-w-0 truncate font-normal"
      ><slot name="meta" /></span>
    </p>
    <div
      class="px-3 pt-1 pb-2.5 text-sm whitespace-pre-wrap text-default"
      :class="{ 'animate-pulse': streaming && !text }"
    >
      <slot>{{ text || (streaming ? '…' : '') }}</slot>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { MessageRole } from '~/lib/workspace'
import { BLOCK_META } from '~/utils/blocks'

/** A message as the editor shows it: its role's colour and icon, then the text. Read-only. */
defineProps<{
  role: MessageRole
  text?: string
  streaming?: boolean
}>()
</script>
