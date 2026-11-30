<template>
  <UModal
    :title="title"
    :dismissible="false"
    :ui="{ title: 'break-words', content: 'sm:max-w-2xl', body: 'flex min-h-0 flex-col gap-3', footer: 'justify-end' }"
  >
    <template #body>
      <!-- A long question scrolls on its own, so the answer field stays in view. -->
      <div
        v-if="description"
        class="max-h-[50vh] min-h-0 shrink overflow-y-auto rounded-md border border-default bg-elevated/50 text-toned"
        data-testid="prompt-description"
      >
        <!-- Read-only, so the question's Markdown (lists, bold, code) shows formatted. -->
        <UEditor
          :model-value="keepLineBreaks(description)"
          content-type="markdown"
          :editable="false"
          :image="false"
          :mention="false"
          :ui="{ base: 'px-3 py-2 text-sm/6 break-words' }"
        />
      </div>
      <UTextarea
        v-model="answer"
        :rows="3"
        autoresize
        :maxrows="12"
        autofocus
        placeholder="Your answer…"
        class="w-full shrink-0"
        data-testid="prompt-answer"
        @keydown.enter.exact.prevent="emit('close', answer)"
      />
      <p class="-mt-1.5 text-xs text-dimmed">
        Enter to continue, Shift+Enter for a new line.
      </p>
    </template>
    <template #footer>
      <UButton
        label="Stop the run"
        color="neutral"
        variant="ghost"
        data-testid="prompt-cancel"
        @click="emit('close', null)"
      />
      <UButton
        :label="submitLabel"
        data-testid="prompt-submit"
        @click="emit('close', answer)"
      />
    </template>
  </UModal>
</template>

<script setup lang="ts">
withDefaults(defineProps<{
  title: string
  description?: string
  submitLabel?: string
}>(), {
  description: undefined,
  submitLabel: 'Continue'
})

const emit = defineEmits<{ close: [answer: string | null] }>()

const answer = ref('')

/**
 * Single line breaks would join lines in Markdown, but a question written line
 * by line should show that way: they become hard breaks (outside code fences).
 */
function keepLineBreaks(text: string): string {
  let fenced = false
  return text.split('\n').map((line, i, lines) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    const next = lines[i + 1]
    return !fenced && line.trim() && next?.trim() ? `${line.trimEnd()}  ` : line
  }).join('\n')
}
</script>
