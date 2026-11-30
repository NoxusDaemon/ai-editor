/**
 * Prompt blocks: the messages and snippet trays a segment is made of, and what
 * gets sent to the model. Pure functions only — no Vue, no I/O.
 */

export const MESSAGE_ROLES = ['system', 'user', 'assistant'] as const
export type MessageRole = (typeof MESSAGE_ROLES)[number]
export type BlockType = MessageRole | 'snippets'

export interface MessageBlock {
  id: string
  kind: 'message'
  role: MessageRole
  /** The text, and what is sent: of a block with several versions, the one shown. */
  content: string
  /**
   * A reply's reasoning ("thinking"), as the model wrote it or as edited: of the
   * version shown. It is sent only when this reply is carried on, so the model
   * goes on from it; never as part of the conversation. Absent with none.
   */
  reasoning?: string
  /**
   * The block's other versions, in order, without the one shown: replies kept
   * when it was regenerated or continued from the caret. Absent with only one.
   */
  versions?: MessageVersion[]
  /** Where the one shown (`content`) goes among all of them, from 0. Absent when it is the last. */
  version?: number
}

/** A kept version of a message: its text, or its text and the reasoning that came with it. */
export type MessageVersion = string | { content: string, reasoning: string }

/** A reusable piece of text that can be dragged into a prompt. */
export interface Snippet {
  id: string
  kind: 'snippet'
  text: string
}

/** A named divider: the snippets after it, up to the next one, form a section. */
export interface SnippetSection {
  id: string
  kind: 'section'
  title: string
}

export type SnippetItem = Snippet | SnippetSection

/** A tray of reusable text snippets. Never sent to the model. */
export interface SnippetsBlock {
  id: string
  kind: 'snippets'
  items: SnippetItem[]
}

export type Block = MessageBlock | SnippetsBlock

export interface ChatMessage {
  role: MessageRole
  content: string
}

export interface GenerateStats {
  stopReason: string
  tokensPerSecond?: number
  predictedTokens?: number
  timeToFirstTokenSec?: number
}

export interface GenerationPlan {
  /** What comes before the reply. */
  messages: ChatMessage[]
  /** Existing assistant block the reply goes into, or `null` to append a new one. */
  targetBlockId: string | null
  /** The reply so far: the model carries on from it. Empty for a fresh reply. */
  prefill: string
  /** The reasoning the reply so far starts with, which the model goes on from. Empty for none. */
  reasoning: string
  /**
   * The reasoning ends part-way: the model carries it on, then replies (`prefill`
   * is empty). Otherwise the reasoning is complete and the reply follows it.
   */
  thinking: boolean
  /**
   * The reply replaces text in the target (Regenerate, or Continue from the
   * caret before its end), so it goes into a new version and the text as it was is kept.
   */
  newVersion: boolean
}

/**
 * Continue a reply from a point in it. Either `prefix`, the reply's text kept
 * before that point, which follows all of the reply's reasoning; or `reasoning`,
 * the reasoning kept before a point in it, from which the model thinks on and
 * then writes the reply again. Regenerate keeps no reasoning: `reasoning: ''`.
 */
export type ContinueFrom = { blockId: string, prefix: string } | { blockId: string, reasoning: string }

export const DEFAULT_USER_PROMPT = 'Who are you, and what can you do?'

export const createId = (): string => crypto.randomUUID()

export const createSnippet = (text = ''): Snippet => ({ id: createId(), kind: 'snippet', text })

export const createSection = (title = ''): SnippetSection => ({ id: createId(), kind: 'section', title })

/** Copies snippet items with fresh ids. */
export const copySnippetItems = (items: readonly SnippetItem[]): SnippetItem[] =>
  items.map(item => ({ ...item, id: createId() }))

/** A copy of `items` with the item at `from` moved to `to`. */
export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items]
  next.splice(to, 0, ...next.splice(from, 1))
  return next
}

export function createBlock(type: BlockType, content = ''): Block {
  if (type === 'snippets') return { id: createId(), kind: 'snippets', items: [] }
  return { id: createId(), kind: 'message', role: type, content }
}

/** Deep copy with fresh ids. */
export const copyBlocks = (blocks: readonly Block[]): Block[] => blocks.map(block => block.kind === 'snippets'
  ? { ...block, id: createId(), items: copySnippetItems(block.items) }
  : { ...block, id: createId(), ...(block.versions && { versions: block.versions.map(copyVersion) }) })

const copyVersion = (version: MessageVersion): MessageVersion => typeof version === 'string' ? version : { ...version }

export const isMessage = (block: Block): block is MessageBlock => block.kind === 'message'

// ── Versions of a message (kept replies) ────────────────────────────────

/** Versions a message block keeps at most; past that the oldest are dropped. */
export const VERSION_LIMIT = 50

/** A message block's text fields: what changes when it shows another version. */
export type VersionFields = Pick<MessageBlock, 'content' | 'reasoning' | 'versions' | 'version'>

/** A version as it is kept: just its text when it has no reasoning. */
export const toVersion = (content: string, reasoning = ''): MessageVersion => reasoning ? { content, reasoning } : content

export const versionText = (version: MessageVersion): string => typeof version === 'string' ? version : version.content

export const versionReasoning = (version: MessageVersion): string => typeof version === 'string' ? '' : version.reasoning

/** How many versions a block has, the one shown included. */
export const versionCount = (block: VersionFields): number => (block.versions?.length ?? 0) + 1

/** Which version a block shows, from 0. */
export function shownVersion(block: VersionFields): number {
  const others = block.versions?.length ?? 0
  return Math.min(Math.max(0, Math.floor(block.version ?? others)), others)
}

/** Every version of a block, in order, the one shown included. */
export function versionsOf(block: VersionFields): MessageVersion[] {
  const others = block.versions ?? []
  const at = shownVersion(block)
  return [...others.slice(0, at), toVersion(block.content, block.reasoning), ...others.slice(at)]
}

/** The text fields of a block holding `all` versions and showing the one at `shown`. */
export function showingVersion(all: readonly MessageVersion[], shown: number): VersionFields {
  const at = Math.min(Math.max(0, shown), all.length - 1)
  const others = all.filter((_, i) => i !== at)
  const version = all[at] ?? ''
  const reasoning = versionReasoning(version)
  return {
    content: versionText(version),
    ...(reasoning && { reasoning }),
    ...(others.length > 0 && { versions: others }),
    ...(at < others.length && { version: at })
  }
}

/** Keeps the block's text as it is and shows a new, last version holding `content` and `reasoning`. */
export function withNewVersion(block: MessageBlock, content: string, reasoning = ''): VersionFields {
  const all = [...versionsOf(block), toVersion(content, reasoning)].slice(-VERSION_LIMIT)
  return showingVersion(all, all.length - 1)
}

/** Shows the block's version at `index` instead. */
export const withVersionShown = (block: MessageBlock, index: number): VersionFields => showingVersion(versionsOf(block), index)

/** Deletes the version shown, then shows the one before it, or the next one if it was the first. */
export function withoutVersion(block: MessageBlock): VersionFields {
  const all = versionsOf(block)
  const at = shownVersion(block)
  if (all.length < 2) return showingVersion(all, 0)
  all.splice(at, 1)
  return showingVersion(all, Math.max(0, at - 1))
}

/** A copy of a block's text fields, to put back later. */
export const versionFields = (block: VersionFields): VersionFields => ({
  content: block.content,
  ...(block.reasoning && { reasoning: block.reasoning }),
  ...(block.versions && { versions: block.versions.map(copyVersion) }),
  ...(block.version !== undefined && { version: block.version })
})

/**
 * Writes `content`, and `reasoning` if given, into the block's version at
 * `index`, still showing the one it shows: a reply streams into its own version.
 */
export function withVersionText(block: VersionFields, index: number, content: string, reasoning?: string): VersionFields {
  const all = versionsOf(block)
  const version = all[index]
  if (version === undefined) return versionFields(block)
  all[index] = toVersion(content, reasoning ?? versionReasoning(version))
  return showingVersion(all, shownVersion(block))
}

/**
 * Takes back the block's new, last version that nothing was written into. The
 * others stay as they are now, edits included, and the oldest comes back if
 * VERSION_LIMIT dropped it to make room (`before` is the block before the new
 * version). Shows the version shown before if the new one is shown, otherwise
 * the one shown now.
 */
export function withoutNewVersion(block: VersionFields, before: VersionFields): VersionFields {
  const now = versionsOf(block)
  const was = versionsOf(before)
  const kept = now.slice(0, -1)
  const lost = Math.max(0, was.length - kept.length)
  const shown = shownVersion(block)
  return showingVersion([...was.slice(0, lost), ...kept], shown === now.length - 1 ? shownVersion(before) : shown + lost)
}

/** A trailing space would split the next word's token; line breaks are kept. */
const cutEnd = (text: string): string => text.replace(/[ \t]+$/, '')

/**
 * Decides what to send and where the reply goes (playground semantics):
 * - A trailing assistant block gets the reply: filled in if empty, carried on
 *   from its end otherwise, so stopping and sending again keeps one reply. One
 *   with reasoning but no text yet (stopped while thinking, or reasoning written
 *   to start it off) is thought on from the end of its reasoning.
 * - Otherwise a new assistant block is appended.
 * - `from` carries on a given assistant block from a point in its text, after
 *   all of its reasoning, or from a point in its reasoning, writing the reply
 *   again; only the messages before it are sent, and what came after that point
 *   is replaced. Replacing text (Regenerate is `from` with no reasoning) writes a
 *   new version of the block, keeping it as it was.
 * Snippets and empty messages are not sent, and neither is the reasoning of
 * replies other than the one carried on.
 */
export function planGeneration(blocks: readonly Block[], from?: ContinueFrom): GenerationPlan {
  const messageBlocks = blocks.filter(isMessage)
  const index = from ? messageBlocks.findIndex(b => b.id === from.blockId) : messageBlocks.length - 1
  const target = messageBlocks[index]?.role === 'assistant' ? messageBlocks[index] : undefined
  const context = target ? messageBlocks.slice(0, index) : messageBlocks

  let prefill = ''
  let reasoning = ''
  let thinking = false
  if (target && from && 'reasoning' in from) {
    reasoning = cutEnd(from.reasoning)
    thinking = reasoning.trim() !== ''
  } else if (target) {
    prefill = cutEnd(from && 'prefix' in from ? from.prefix : target.content)
    reasoning = target.reasoning ?? ''
    thinking = !from && prefill.trim() === '' && reasoning.trim() !== ''
    if (thinking) {
      prefill = ''
      reasoning = cutEnd(reasoning)
    }
  }
  if (!reasoning.trim()) reasoning = ''

  const had = { content: target?.content.trim() ?? '', reasoning: target?.reasoning?.trim() ?? '' }
  return {
    messages: context
      .filter(b => b.content.trim() !== '')
      .map(b => ({ role: b.role, content: b.content })),
    targetBlockId: target?.id ?? null,
    prefill,
    reasoning,
    thinking,
    newVersion: (had.content !== '' || had.reasoning !== '') && (had.content !== prefill.trim() || had.reasoning !== reasoning.trim())
  }
}

export function hasPrompt(plan: GenerationPlan): boolean {
  return plan.messages.some(m => m.role !== 'assistant')
}

/** Whether the blocks hold anything the user wrote (the default prompt doesn't count). */
export function blocksHaveContent(blocks: readonly Block[]): boolean {
  return blocks.some(block => block.kind === 'snippets'
    ? block.items.length > 0
    : (block.content.trim() !== '' && !(block.role === 'user' && block.content === DEFAULT_USER_PROMPT))
      || !!block.reasoning?.trim()
      || !!block.versions?.some(version => versionText(version).trim() !== '' || versionReasoning(version).trim() !== ''))
}
