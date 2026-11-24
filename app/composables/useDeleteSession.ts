import { sessionHasContent, type Session } from '~/lib/workspace'
import { useServices } from '~/services/container'

/**
 * Deletes a session for good, open or archived, asking first if it holds
 * anything the user made. Resolves to whether it was deleted.
 */
export function useDeleteSession() {
  const workspace = useWorkspaceStore()

  return async (session: Session): Promise<boolean> => {
    if (sessionHasContent(session)) {
      const confirmed = await useServices().dialogs.confirm({
        title: `Delete ${session.title}?`,
        description: 'Its flow, saved runs and memory are deleted from the workspace for good. Export it first to keep a copy.',
        confirmLabel: 'Delete session',
        danger: true
      })
      if (!confirmed) return false
    }
    workspace.deleteSession(session.id)
    return true
  }
}
