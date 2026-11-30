<template>
  <section
    class="group/block overflow-hidden rounded-lg border border-l-4 border-default bg-default shadow-xs transition-shadow focus-within:shadow-md"
    :class="meta.accent"
    :data-role="block.role"
    data-testid="message-block"
  >
    <header class="flex items-center gap-1 border-b border-default bg-elevated/40 px-1.5 py-1">
      <UButton
        icon="i-lucide-grip-vertical"
        color="neutral"
        variant="ghost"
        size="xs"
        class="cursor-grab active:cursor-grabbing"
        aria-label="Drag to reorder"
        data-drag-handle
      />
      <USelect
        :model-value="block.role"
        :items="roleItems"
        :icon="meta.icon"
        variant="ghost"
        size="xs"
        class="w-32 font-medium"
        aria-label="Message role"
        @update:model-value="role => workspace.setRole(sessionId, segmentId, block.id, role)"
      />
      <UTooltip
        v-if="count > 1"
        text="Kept versions, e.g. earlier replies. The one shown is the one sent."
      >
        <div
          class="flex items-center"
          data-testid="versions"
        >
          <UButton
            icon="i-lucide-chevron-left"
            color="neutral"
            variant="ghost"
            size="xs"
            aria-label="Previous version"
            :disabled="shown === 0"
            data-testid="previous-version"
            @click="workspace.showVersion(sessionId, segmentId, block.id, shown - 1)"
          />
          <span
            class="min-w-9 text-center text-xs text-muted tabular-nums"
            data-testid="version-label"
          >{{ shown + 1 }} / {{ count }}</span>
          <UButton
            icon="i-lucide-chevron-right"
            color="neutral"
            variant="ghost"
            size="xs"
            aria-label="Next version"
            :disabled="shown === count - 1"
            data-testid="next-version"
            @click="workspace.showVersion(sessionId, segmentId, block.id, shown + 1)"
          />
        </div>
      </UTooltip>
      <UBadge
        v-if="writing !== null"
        :label="streaming ? 'Generating' : `Generating version ${writing + 1}`"
        data-testid="generating"
        icon="i-lucide-loader-circle"
        color="info"
        variant="subtle"
        size="sm"
        :ui="{ leadingIcon: 'animate-spin' }"
      />

      <UTooltip text="Rough estimate: 4 characters per token">
        <span class="ms-auto px-1 text-xs text-dimmed tabular-nums">≈ {{ tokens }} tokens</span>
      </UTooltip>
      <div class="flex items-center opacity-0 transition-opacity group-hover/block:opacity-100 group-focus-within/block:opacity-100">
        <template v-if="block.role === 'assistant'">
          <UTooltip
            v-if="!showsThinking"
            text="Add thinking: write how the model should start thinking, then carry it on"
          >
            <UButton
              icon="i-lucide-brain"
              color="neutral"
              variant="ghost"
              size="xs"
              aria-label="Add thinking"
              :disabled="streaming"
              data-testid="add-reasoning"
              @click="addThinking"
            />
          </UTooltip>
          <UTooltip
            text="Continue from the caret: writes the rest again after the thinking and the text before the caret, as a new version"
            :kbds="['meta', 'shift', 'enter']"
          >
            <UButton
              icon="i-lucide-text-cursor-input"
              color="neutral"
              variant="ghost"
              size="xs"
              aria-label="Continue from the caret"
              :disabled="busy || !editor?.hasCaret"
              data-testid="continue-from-caret"
              @click="continueFromCaret"
            />
          </UTooltip>
          <UTooltip text="Regenerate: think and write a new reply; this one is kept as an earlier version">
            <UButton
              icon="i-lucide-refresh-cw"
              color="neutral"
              variant="ghost"
              size="xs"
              aria-label="Regenerate"
              :disabled="busy"
              data-testid="regenerate"
              @click="generation.send(sessionId, segmentId, { blockId: block.id, reasoning: '' })"
            />
          </UTooltip>
        </template>
        <UTooltip
          v-if="count > 1"
          text="Delete this version (the others stay)"
        >
          <UButton
            icon="i-lucide-message-square-x"
            color="neutral"
            variant="ghost"
            size="xs"
            aria-label="Delete this version"
            :disabled="busy"
            data-testid="remove-version"
            @click="workspace.removeVersion(sessionId, segmentId, block.id)"
          />
        </UTooltip>
        <UTooltip :text="copied ? 'Copied' : 'Copy'">
          <UButton
            :icon="copied ? 'i-lucide-check' : 'i-lucide-copy'"
            color="neutral"
            variant="ghost"
            size="xs"
            aria-label="Copy message"
            :disabled="!block.content"
            @click="copy(block.content)"
          />
        </UTooltip>
        <UTooltip text="Remove">
          <UButton
            icon="i-lucide-trash-2"
            color="error"
            variant="ghost"
            size="xs"
            aria-label="Remove message"
            data-testid="remove-block"
            @click="emit('remove')"
          />
        </UTooltip>
      </div>
    </header>

    <div
      v-if="showsThinking"
      class="flex items-start gap-1 border-b border-default py-2 ps-4 pe-1.5"
      data-testid="reasoning"
    >
      <!-- The text only tells it there is something to show: the editor shows it. -->
      <UChatReasoning
        v-model:open="thinkingOpen"
        :text="block.reasoning || ' '"
        :streaming="thinking"
        class="min-w-0 flex-1"
        :ui="{ body: 'max-h-80 pt-1 whitespace-normal' }"
      >
        <PromptEditor
          ref="thoughts"
          :model-value="block.reasoning ?? ''"
          placeholder="The model's thoughts. Delete what it shouldn't follow, or write where it should go, then continue thinking from the caret."
          compact
          :readonly="streaming"
          :continuable="!busy"
          @update:model-value="editThinking"
          @continue="reasoning => generation.send(sessionId, segmentId, { blockId: block.id, reasoning })"
        />
      </UChatReasoning>
      <div class="flex shrink-0 items-center">
        <UTooltip
          text="Continue thinking from the caret: the model thinks on from the thinking before it, then writes the reply again, as a new version"
          :kbds="['meta', 'shift', 'enter']"
        >
          <UButton
            icon="i-lucide-text-cursor-input"
            color="neutral"
            variant="ghost"
            size="xs"
            aria-label="Continue thinking from the caret"
            :disabled="busy || !thinkingOpen || !thoughts?.hasCaret"
            data-testid="continue-thinking"
            @click="continueThinking"
          />
        </UTooltip>
        <UTooltip text="Delete the thinking">
          <UButton
            icon="i-lucide-eraser"
            color="neutral"
            variant="ghost"
            size="xs"
            aria-label="Delete the thinking"
            :disabled="streaming"
            data-testid="remove-reasoning"
            @click="removeThinking"
          />
        </UTooltip>
      </div>
    </div>

    <PromptEditor
      ref="editor"
      :model-value="block.content"
      :placeholder="meta.placeholder"
      :readonly="streaming"
      :continuable="block.role === 'assistant' && !busy"
      @update:model-value="content => workspace.updateMessage(sessionId, segmentId, block.id, { content })"
      @continue="prefix => generation.send(sessionId, segmentId, { blockId: block.id, prefix })"
    />
  </section>
</template>

<script setup lang="ts">
import { MESSAGE_ROLES, shownVersion, versionCount, type MessageBlock } from '~/lib/workspace'
import { BLOCK_META } from '~/utils/blocks'

const props = defineProps<{
  sessionId: string
  segmentId: string
  block: MessageBlock
  /** A reply is being written into the version shown. */
  streaming?: boolean
}>()

const emit = defineEmits<{ remove: [] }>()

const workspace = useWorkspaceStore()
const generation = useGenerationStore()
const { copy, copied } = useCopyButton()

const editor = useTemplateRef('editor')
const busy = computed(() => generation.isRunning(props.segmentId))
const count = computed(() => versionCount(props.block))
const shown = computed(() => shownVersion(props.block))
/** The version a reply is being written into, shown or not. */
const writing = computed(() => {
  const run = generation.runs[props.segmentId]
  return run?.status === 'running' && run.blockId === props.block.id ? run.version : null
})

function continueFromCaret() {
  const prefix = editor.value?.textBeforeCaret()
  if (prefix != null) void generation.send(props.sessionId, props.segmentId, { blockId: props.block.id, prefix })
}

// ── Thinking: the reply's reasoning, which can be edited and carried on ──

const thoughts = useTemplateRef('thoughts')
const thinkingOpen = ref(false)
/**
 * The thinking is being written in: added to a reply that had none, or edited.
 * Its editor stays while that leaves it empty, until the thinking is deleted.
 */
const writingThoughts = ref(false)
const showsThinking = computed(() => props.block.role === 'assistant' && (!!props.block.reasoning || writingThoughts.value))
/** The model is still thinking: the reply itself hasn't started. */
const thinking = computed(() => !!props.streaming && !props.block.content)

async function addThinking() {
  writingThoughts.value = true
  thinkingOpen.value = true
  await nextTick()
  thoughts.value?.focus()
}

function editThinking(reasoning: string) {
  writingThoughts.value = true
  workspace.updateMessage(props.sessionId, props.segmentId, props.block.id, { reasoning })
}

function continueThinking() {
  const reasoning = thoughts.value?.textBeforeCaret()
  if (reasoning != null) void generation.send(props.sessionId, props.segmentId, { blockId: props.block.id, reasoning })
}

function removeThinking() {
  writingThoughts.value = false
  workspace.removeReasoning(props.sessionId, props.segmentId, props.block.id)
}

const meta = computed(() => BLOCK_META[props.block.role])
const roleItems = MESSAGE_ROLES.map(role => ({ label: BLOCK_META[role].label, value: role, icon: BLOCK_META[role].icon }))
const tokens = computed(() => Math.ceil(props.block.content.length / 4))
</script>
