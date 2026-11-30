<template>
  <UPopover
    v-model:open="open"
    :content="{ align: 'end' }"
  >
    <UButton
      icon="i-lucide-archive"
      :label="count ? String(count) : undefined"
      color="neutral"
      variant="ghost"
      size="sm"
      :aria-label="count ? `Archived sessions (${count})` : 'Archived sessions'"
      data-testid="archive-button"
    />

    <template #content>
      <div
        class="flex max-h-[min(28rem,70vh)] w-80 flex-col"
        data-testid="archive-list"
      >
        <div class="border-b border-default px-3 py-2">
          <p class="text-sm font-semibold text-highlighted">
            Archived sessions
          </p>
          <p class="text-xs text-muted">
            Closed tabs wait here with their runs and memory. Click one to open it again.
          </p>
        </div>

        <div
          v-if="count > FILTER_FROM"
          class="border-b border-default p-2"
        >
          <UInput
            v-model="query"
            icon="i-lucide-search"
            placeholder="Find an archived session"
            size="sm"
            class="w-full"
            aria-label="Find an archived session"
          />
        </div>

        <ul
          v-if="shown.length"
          class="min-h-0 overflow-y-auto p-1"
        >
          <li
            v-for="session in shown"
            :key="session.id"
            class="flex items-center gap-1 rounded-md hover:bg-elevated"
            data-testid="archived-session"
          >
            <button
              type="button"
              class="flex min-w-0 flex-1 flex-col items-start rounded-md px-2 py-1.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-primary"
              :title="`Open ${session.title}`"
              data-testid="reopen-session"
              @click="reopen(session)"
            >
              <span class="w-full truncate text-sm text-default">{{ session.title }}</span>
              <span class="text-xs text-dimmed">Archived {{ formatDate(session.archivedAt) }}</span>
            </button>
            <UDropdownMenu
              :items="sessionItems(session)"
              :content="{ align: 'end' }"
            >
              <UButton
                icon="i-lucide-ellipsis"
                size="xs"
                color="neutral"
                variant="ghost"
                :aria-label="`Copy or move ${session.title}`"
                data-testid="archived-menu"
              />
            </UDropdownMenu>
            <UButton
              icon="i-lucide-trash-2"
              size="xs"
              color="error"
              variant="ghost"
              :aria-label="`Delete ${session.title}`"
              data-testid="delete-archived"
              @click="deleteSession(session)"
            />
          </li>
        </ul>
        <p
          v-else
          class="px-3 py-6 text-center text-sm text-muted"
        >
          {{ query.trim() ? 'No archived session has that name.' : 'Nothing archived. Closing a tab puts its session here.' }}
        </p>
      </div>
    </template>
  </UPopover>
</template>

<script setup lang="ts">
import type { Session } from '~/lib/workspace'

/** The filter shows once the archive holds more sessions than this. */
const FILTER_FROM = 6

const workspace = useWorkspaceStore()
const deleteSession = useDeleteSession()
const { sessionItems } = useTransferMenu()

const open = ref(false)
const query = ref('')

const count = computed(() => workspace.archivedSessions.length)

const shown = computed(() => {
  const needle = query.value.trim().toLocaleLowerCase()
  return needle
    ? workspace.archivedSessions.filter(session => session.title.toLocaleLowerCase().includes(needle))
    : workspace.archivedSessions
})

watch(open, (isOpen) => {
  if (!isOpen) query.value = ''
})

const formatDate = (at?: number) => new Date(at ?? 0).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function reopen(session: Session) {
  workspace.unarchiveSession(session.id)
  open.value = false
}
</script>
