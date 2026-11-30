<template>
  <!-- Unpinned: a rail along the edge. Pointing at it, or clicking it, slides the panel in over the canvas. -->
  <div
    v-if="!pinned"
    ref="rail"
    class="flex w-8 shrink-0 flex-col items-center border-default bg-elevated/30 py-2"
    :class="side === 'left' ? 'border-e' : 'border-s'"
    :data-testid="`${testId}-rail`"
  >
    <UTooltip
      :text="`Show ${title.toLowerCase()}`"
      :content="{ side: side === 'left' ? 'right' : 'left' }"
    >
      <UButton
        :icon="icon"
        color="neutral"
        variant="ghost"
        size="xs"
        :aria-label="`Show ${title.toLowerCase()}`"
        :aria-expanded="open"
        @click="clicked = !open"
      />
    </UTooltip>
    <button
      type="button"
      class="mt-2 flex-1 cursor-pointer text-xs font-medium text-muted [writing-mode:vertical-rl] hover:text-default"
      :class="{ 'rotate-180': side === 'left' }"
      tabindex="-1"
      @click="clicked = !open"
    >
      {{ title }}
    </button>
  </div>

  <aside
    ref="panel"
    class="flex shrink-0 flex-col border-default bg-default"
    :class="panelClass"
    :style="{ width: `${width}px` }"
    :inert="!pinned && !open"
    :aria-label="title"
    :data-testid="testId"
    @dragstart="onDragStart"
  >
    <header class="flex h-10 shrink-0 items-center gap-1 border-b border-default bg-elevated/40 px-2">
      <UIcon
        :name="icon"
        class="size-4 shrink-0 text-muted"
      />
      <span class="ms-1 min-w-0 flex-1 truncate text-xs font-semibold text-highlighted">
        <slot name="title">{{ title }}</slot>
      </span>
      <slot name="actions" />
      <UTooltip :text="pinned ? 'Unpin: fold it to the edge' : 'Pin it open'">
        <UButton
          :icon="pinned ? 'i-lucide-pin-off' : 'i-lucide-pin'"
          color="neutral"
          variant="ghost"
          size="xs"
          :aria-pressed="pinned"
          :aria-label="pinned ? `Unpin ${title.toLowerCase()}` : `Pin ${title.toLowerCase()}`"
          :data-testid="`${testId}-pin`"
          @click="togglePin"
        />
      </UTooltip>
    </header>

    <div class="flex min-h-0 flex-1 flex-col">
      <slot />
    </div>

    <!-- Drag the inner edge to resize; arrow keys work when it has focus. -->
    <div
      role="separator"
      aria-orientation="vertical"
      :aria-label="`Resize ${title.toLowerCase()}`"
      :aria-valuenow="width"
      :aria-valuemin="minWidth"
      :aria-valuemax="maxWidth"
      tabindex="0"
      class="absolute inset-y-0 z-10 w-1.5 cursor-col-resize transition-colors hover:bg-primary/40 focus-visible:bg-primary/60 focus-visible:outline-none"
      :class="[side === 'left' ? '-right-0.75' : '-left-0.75', { 'bg-primary/60': resizing }]"
      :data-testid="`${testId}-resize`"
      @pointerdown="startResize"
      @keydown.left.prevent="nudge(side === 'left' ? -16 : 16)"
      @keydown.right.prevent="nudge(side === 'left' ? 16 : -16)"
      @dblclick="setWidth(defaultWidth)"
    />
  </aside>
</template>

<script setup lang="ts">
import { useActiveElement, useEventListener } from '@vueuse/core'

const props = withDefaults(defineProps<{
  /** Remembers the panel's width under this name. */
  id: string
  side: 'left' | 'right'
  title: string
  icon: string
  defaultWidth?: number
  minWidth?: number
  maxWidth?: number
  testId?: string
}>(), {
  defaultWidth: 288,
  minWidth: 200,
  maxWidth: 900,
  testId: 'side-panel'
})

/** Pinned: docked beside the canvas. Unpinned: folded to a rail, sliding in on demand. */
const pinned = defineModel<boolean>('pinned', { required: true })

/** Passing the edge on the way somewhere else shouldn't open the panel. */
const OPEN_DELAY_MS = 120
/** Grace period for overshooting the panel's edge. */
const CLOSE_DELAY_MS = 300

const settings = useSettingsStore()
const rail = useTemplateRef('rail')
const panel = useTemplateRef('panel')

const width = computed(() => Math.min(props.maxWidth, Math.max(props.minWidth, settings.panelWidths[props.id] ?? props.defaultWidth)))

function setWidth(value: number) {
  settings.panelWidths = { ...settings.panelWidths, [props.id]: Math.round(Math.min(props.maxWidth, Math.max(props.minWidth, value))) }
}

const nudge = (delta: number) => setWidth(width.value + delta)

const resizing = ref(false)

function startResize(event: PointerEvent) {
  if (event.button !== 0) return
  event.preventDefault()
  const handle = event.currentTarget as HTMLElement
  handle.setPointerCapture(event.pointerId)
  const startX = event.clientX
  const startWidth = width.value
  resizing.value = true
  const move = (e: PointerEvent) => setWidth(startWidth + (props.side === 'left' ? e.clientX - startX : startX - e.clientX))
  const end = () => {
    resizing.value = false
    handle.removeEventListener('pointermove', move)
    handle.removeEventListener('pointerup', end)
    handle.removeEventListener('pointercancel', end)
  }
  handle.addEventListener('pointermove', move)
  handle.addEventListener('pointerup', end)
  handle.addEventListener('pointercancel', end)
}

// ── Sliding in and out while unpinned ──────────────────────────────────

const hovered = ref(false)
const clicked = ref(false)

// Typing in one of its fields keeps the panel open even if the pointer wanders off.
const activeElement = useActiveElement()
const editing = computed(() => !!activeElement.value && !!panel.value?.contains(activeElement.value) && activeElement.value.matches('input, textarea, [contenteditable]'))

const open = computed(() => hovered.value || clicked.value || resizing.value || editing.value)

const panelClass = computed(() => {
  const left = props.side === 'left'
  // Only one position class at a time: with both, `relative` wins in Tailwind's order and the
  // folded panel would keep taking up room beside the canvas.
  if (pinned.value) return ['relative', left ? 'border-e' : 'border-s']
  return [
    'absolute inset-y-0 z-30 transition-transform duration-200 ease-out',
    left ? 'left-8 border-e' : 'right-8 border-s',
    open.value ? 'translate-x-0 shadow-xl' : left ? '-translate-x-[calc(100%+2rem)]' : 'translate-x-[calc(100%+2rem)]'
  ]
})

let timer: ReturnType<typeof setTimeout> | undefined

/** Moves `hovered` to `value` after a short delay; changing course in the meantime cancels it. */
function settle(value: boolean) {
  if (value === hovered.value) {
    clearTimeout(timer)
    timer = undefined
    return
  }
  timer ??= setTimeout(() => {
    timer = undefined
    hovered.value = value
    if (!value) clicked.value = false
  }, value ? OPEN_DELAY_MS : CLOSE_DELAY_MS)
}

useEventListener(document, 'mousemove', (event: MouseEvent) => {
  if (pinned.value || resizing.value) return
  const target = event.target as Node
  const inside = !!rail.value?.contains(target) || !!panel.value?.contains(target)
  // Don't open while a button is held, e.g. when selecting text towards the edge.
  settle(inside && (hovered.value || clicked.value || event.buttons === 0))
}, { passive: true })

useEventListener(document, 'mouseleave', () => settle(false))

onBeforeUnmount(() => clearTimeout(timer))

/** Gets out of the way of a drag (e.g. a snippet), so the whole prompt area is a drop target. */
function onDragStart() {
  // Deferred because changing the page during dragstart can cancel the drag.
  setTimeout(hide)
}

function hide() {
  if (pinned.value) return
  clearTimeout(timer)
  timer = undefined
  hovered.value = false
  clicked.value = false
}

function togglePin() {
  // Stay open after unpinning until the pointer leaves.
  hovered.value = pinned.value
  pinned.value = !pinned.value
}

defineExpose({ hide })
</script>
