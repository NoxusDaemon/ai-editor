/** Global keyboard shortcuts. `meta` is Ctrl on Windows/Linux and ⌘ on macOS. */
export function useAppShortcuts() {
  const vault = useVaultStore()
  const workspace = useWorkspaceStore()
  const generation = useGenerationStore()
  const flowRun = useFlowRunStore()
  const view = useFlowViewStore()
  const openWindow = useOpenWindow()

  /** Inside a zoomed-in segment, Send tries that segment; elsewhere, Run runs the flow. */
  function sendOrRun() {
    const sessionId = workspace.activeId
    const focused = view.focusedId(sessionId)
    if (focused && workspace.findSegment(sessionId, focused)) generation.toggle(sessionId, focused)
    else if (flowRun.isRunning(sessionId)) flowRun.stop(sessionId)
    else {
      view.runPanelOpen = true
      void flowRun.run(sessionId)
    }
  }

  /** Editing shortcuts do nothing on the start screen. */
  const whenOpen = (handler: () => void) => () => {
    if (vault.isOpen) handler()
  }

  defineShortcuts({
    // Changes are written as they happen; this just doesn't wait for the next write.
    meta_s: { usingInput: true, handler: whenOpen(() => void vault.flush()) },
    meta_o: { usingInput: true, handler: () => void vault.open() },
    meta_shift_n: { usingInput: true, handler: () => void openWindow() },
    meta_t: { usingInput: true, handler: whenOpen(() => workspace.addSession()) },
    meta_enter: { usingInput: true, handler: whenOpen(sendOrRun) },
    // Text fields keep their own undo.
    meta_z: whenOpen(() => workspace.undo(workspace.activeId)),
    meta_shift_z: whenOpen(() => workspace.redo(workspace.activeId)),
    meta_y: whenOpen(() => workspace.redo(workspace.activeId))
  })
}
