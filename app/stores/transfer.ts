import { defineStore } from 'pinia'
import { readSidebars } from '~/lib/schema'
import { addSnippetGroup, snippetGroup } from '~/lib/sidebars'
import { createSidebars, isArchived, type SidebarSide } from '~/lib/workspace'
import { errorMessage, useServices } from '~/services/container'
import type { OpenWorkspace } from '~/services/vault'
import { useFlowRunStore } from './flowRun'
import { useGenerationStore } from './generation'
import { useVaultStore } from './vault'
import { useWorkspaceStore } from './workspace'

export type TransferMode = 'copy' | 'move'

/** Adding snippets is based on the target's snippets as read; if another window changes them meanwhile, read and try again this often. */
const SNIPPET_ATTEMPTS = 3

const plural = (count: number, one: string, many: string) => count === 1 ? one : `${count} ${many}`

/**
 * Copying and moving sessions and snippets to a workspace open in another
 * window. A copy gets new ids; a move is a copy, then deleting the original
 * here only once the copy is written, so a failure never loses anything.
 */
export const useTransferStore = defineStore('transfer', () => {
  const workspace = useWorkspaceStore()
  const vault = useVaultStore()

  /** A session that is running or generating can be copied as it is, but not moved. */
  function isBusy(sessionId: string) {
    return useFlowRunStore().isRunning(sessionId) || useGenerationStore().isSessionBusy(sessionId)
  }

  /**
   * Copies sessions, with their saved runs and memory, to the end of `target`'s
   * (archived ones into its archive), or moves them there.
   */
  async function sendSessions(ids: readonly string[], target: OpenWorkspace, mode: TransferMode): Promise<boolean> {
    const { dialogs, vault: database } = useServices()
    const sessions = ids.flatMap(id => workspace.findSession(id) ?? [])
    if (!sessions.length) return false
    const busy = mode === 'move' && sessions.find(session => isBusy(session.id))
    if (busy) {
      dialogs.notify({ title: `${busy.title} is running`, description: 'Stop it before moving it. It can be copied while it runs.', color: 'warning' })
      return false
    }
    // Runs saved a moment ago are written first, so they go along.
    await vault.flush()
    const copies = sessions.map((session) => {
      const id = crypto.randomUUID()
      return { from: session.id, id, data: JSON.stringify({ ...session, id }) }
    })
    const what = sessions.length === 1 ? sessions[0]!.title : `${sessions.length} sessions`
    try {
      await database.copySessions(target.path, copies)
    } catch (error) {
      dialogs.notify({ title: `Could not ${mode} ${what} to ${target.name}`, description: errorMessage(error), color: 'error' })
      return false
    }
    // The copy is written: only now does the original go. Its runs and memory go with it.
    if (mode === 'move') for (const session of sessions) workspace.deleteSession(session.id)
    const archived = sessions.filter(isArchived).length
    dialogs.notify({
      title: `${mode === 'move' ? 'Moved' : 'Copied'} ${what} to ${target.name}`,
      description: archived ? `${plural(archived, 'It is', 'of them are')} in its archive.` : undefined,
      color: 'success'
    })
    return true
  }

  /**
   * Copies a snippet, or a section heading with its snippets, to the same side
   * of `target`'s snippets (under a heading of the same name), or moves it there.
   */
  async function sendSnippets(side: SidebarSide, id: string, target: OpenWorkspace, mode: TransferMode): Promise<boolean> {
    const { dialogs, vault: database } = useServices()
    const group = snippetGroup(workspace.sidebars[side], id)
    if (!group) return false
    const what = group.section && group.ids[0] === group.section.id
      ? `${group.section.title || 'Section'} and its snippets`
      : plural(group.snippets.length, 'Snippet', 'snippets')
    try {
      let added: number | null = null
      for (let attempt = 0; attempt < SNIPPET_ATTEMPTS && added === null; attempt++) {
        const current = await database.peekMeta(target.path, 'sidebars')
        let theirs = current.value === null ? createSidebars() : null
        try {
          theirs ??= readSidebars(JSON.parse(current.value!))
        } catch {
          // Not JSON: refused below.
        }
        if (!theirs) throw new Error(`The snippets in ${target.name} can't be read.`)
        const next = addSnippetGroup(theirs[side], group)
        const result = await database.writeTo(target.path, [
          { op: 'putMeta', key: 'sidebars', value: JSON.stringify({ ...theirs, [side]: next.items }), base: current.revision }
        ])
        if (!result.conflicts.length) added = next.added
      }
      if (added === null) throw new Error(`The snippets in ${target.name} keep changing. Try again.`)
      if (mode === 'move') {
        const moved = new Set(group.ids)
        workspace.setSidebar(side, workspace.sidebars[side].filter(item => !moved.has(item.id)))
      }
      dialogs.notify({
        title: `${mode === 'move' ? 'Moved' : 'Copied'} ${what} to ${target.name}`,
        description: added ? undefined : `${target.name} already had ${group.snippets.length === 1 ? 'it' : 'them'}.`,
        color: 'success'
      })
      return true
    } catch (error) {
      dialogs.notify({ title: `Could not ${mode} to ${target.name}`, description: errorMessage(error), color: 'error' })
      return false
    }
  }

  return { isBusy, sendSessions, sendSnippets }
})
