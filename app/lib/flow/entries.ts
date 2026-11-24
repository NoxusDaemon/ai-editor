/**
 * Store memory entries: merging a run's changes with edits made while it ran,
 * and turning entries saved as JSON into readable text.
 */
import { memoryEntries, readableText } from './readable'

/** The most entries a store keeps; older ones are dropped first. */
export const MAX_STORED_ENTRIES = 1000

/** Counts of each text in a list, for comparing lists that may repeat entries. */
function counts(list: readonly string[]): Map<string, number> {
  const map = new Map<string, number>()
  for (const text of list) map.set(text, (map.get(text) ?? 0) + 1)
  return map
}

/** `list` without one occurrence of each text in `removed` (as many times as it is there). */
function without(list: readonly string[], removed: Map<string, number>): string[] {
  const left = new Map(removed)
  return list.filter((text) => {
    const n = left.get(text) ?? 0
    if (!n) return true
    left.set(text, n - 1)
    return false
  })
}

/**
 * Applies what a run changed in a store (from `base`, the entries it started
 * with, to `ran`, the entries it ended with) to `current`, the entries as they
 * are now, so entries added, edited or removed by hand while it ran are kept.
 */
export function mergeEntries(base: readonly string[], ran: readonly string[], current: readonly string[]): string[] {
  const baseCounts = counts(base)
  const ranCounts = counts(ran)
  const removed = new Map<string, number>()
  for (const [text, n] of baseCounts) {
    const gone = n - (ranCounts.get(text) ?? 0)
    if (gone > 0) removed.set(text, gone)
  }
  const added = without(ran, baseCounts)
  const merged = [...without(current, removed), ...added]
  return merged.slice(-MAX_STORED_ENTRIES)
}

/**
 * Entries saved as JSON objects or lists, as readable text (a list becomes one
 * entry per item); anything else stays as it is.
 */
export function readableEntries(entries: readonly string[]): string[] {
  return entries.flatMap((entry) => {
    const value = jsonOf(entry)
    const readable = value === undefined ? [] : memoryEntries(value)
    return readable.length ? readable : [entry]
  })
}

function jsonOf(entry: string): unknown {
  const text = entry.trim()
  if (!/^[[{]/.test(text)) return undefined
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null ? value : undefined
  } catch {
    return undefined
  }
}

/** An entry saved as a JSON object or list, as readable text; anything else stays as it is. */
export function readableEntry(entry: string): string {
  const text = entry.trim()
  if (!/^[[{]/.test(text)) return entry
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null ? readableText(value) || entry : entry
  } catch {
    return entry
  }
}
