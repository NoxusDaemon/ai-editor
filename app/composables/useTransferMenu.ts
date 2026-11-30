import type { ContextMenuItem } from '@nuxt/ui'
import type { Session, SidebarSide } from '~/lib/workspace'
import type { OpenWorkspace } from '~/services/vault'
import type { TransferMode } from '~/stores/transfer'

/**
 * "Copy to" and "Move to" menu items, listing the workspaces open in other
 * windows, for sessions (tabs and the archive) and snippets.
 */
export function useTransferMenu() {
  const vault = useVaultStore()
  const transfer = useTransferStore()
  const openWindow = useOpenWindow()

  /** One item per other workspace; with none, a way to open one in a new window. */
  function targets(send: (target: OpenWorkspace) => void): ContextMenuItem[] {
    if (!vault.others.length) {
      return [
        { type: 'label', label: 'No other workspace is open' },
        { label: 'New window', icon: 'i-lucide-app-window', onSelect: () => void openWindow() }
      ]
    }
    // Two files of the same name are told apart by their folder.
    const names = vault.others.map(target => target.name)
    return vault.others.map(target => ({
      label: target.name,
      icon: 'i-lucide-lock-keyhole',
      ...(names.indexOf(target.name) !== names.lastIndexOf(target.name) && { description: target.path }),
      onSelect: () => send(target)
    }))
  }

  function items(send: (target: OpenWorkspace, mode: TransferMode) => void, moveDisabled = false): ContextMenuItem[] {
    return [
      { label: 'Copy to', icon: 'i-lucide-copy-plus', children: targets(target => send(target, 'copy')) },
      { label: 'Move to', icon: 'i-lucide-folder-output', disabled: moveDisabled, children: targets(target => send(target, 'move')) }
    ]
  }

  /** A session goes with its saved runs and memory; a running one can be copied but not moved. */
  const sessionItems = (session: Session): ContextMenuItem[] =>
    items((target, mode) => void transfer.sendSessions([session.id], target, mode), transfer.isBusy(session.id))

  /** A snippet, or a section heading with its snippets. */
  const snippetItems = (side: SidebarSide, id: string): ContextMenuItem[] =>
    items((target, mode) => void transfer.sendSnippets(side, id, target, mode))

  return { sessionItems, snippetItems }
}
