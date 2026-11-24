/**
 * Reasoning written inline as `<think>…</think>` at the start of a reply, as
 * some servers send it from reasoning models instead of in a field of its own.
 * Pure string handling, no Vue or I/O.
 */

const OPEN = '<think>'
const CLOSE = '</think>'

export interface ThinkSplitter {
  /** The next piece of the streamed reply. */
  push(delta: string): void
  /** The reply is complete: anything held back goes out. */
  end(): void
}

/** How much of the end of `text` could be the start of `tag`, still to come. */
function partialTag(text: string, tag: string): number {
  for (let length = Math.min(tag.length - 1, text.length); length > 0; length--) {
    if (text.endsWith(tag.slice(0, length))) return length
  }
  return 0
}

/**
 * Splits a streamed reply that opens with `<think>` into reasoning (up to
 * `</think>`) and the reply proper. Only a tag at the very start counts, so a
 * reply that mentions the tags later on is passed through as it is. Tags split
 * across pieces are held back until it is clear what they are.
 */
export function createThinkSplitter(onText: (delta: string) => void, onReasoning: (delta: string) => void): ThinkSplitter {
  let state: 'start' | 'thinking' | 'after' | 'text' = 'start'
  let held = ''

  function push(delta: string) {
    if (state === 'text') {
      if (delta) onText(delta)
      return
    }
    held += delta

    if (state === 'start') {
      const trimmed = held.trimStart()
      if (trimmed.length < OPEN.length && OPEN.startsWith(trimmed)) return
      if (!trimmed.startsWith(OPEN)) {
        state = 'text'
        const text = held
        held = ''
        onText(text)
        return
      }
      state = 'thinking'
      held = trimmed.slice(OPEN.length)
    }

    if (state === 'thinking') {
      const end = held.indexOf(CLOSE)
      if (end === -1) {
        const keep = partialTag(held, CLOSE)
        const reasoning = held.slice(0, held.length - keep)
        held = held.slice(held.length - keep)
        if (reasoning) onReasoning(reasoning)
        return
      }
      const reasoning = held.slice(0, end)
      held = held.slice(end + CLOSE.length)
      state = 'after'
      if (reasoning) onReasoning(reasoning)
    }

    // The blank lines between the reasoning and the reply aren't part of the reply.
    const text = held.trimStart()
    held = ''
    if (text) {
      state = 'text'
      onText(text)
    }
  }

  function end() {
    const rest = held
    held = ''
    if (!rest) return
    if (state === 'thinking') onReasoning(rest)
    else if (state !== 'after') onText(rest)
  }

  return { push, end }
}
