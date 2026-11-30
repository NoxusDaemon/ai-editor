/**
 * Three-way merging of JSON values, for windows that show the same workspace:
 * when another window's change to a session (or the snippets) arrives while
 * this window has changes of its own not yet written, both are kept.
 *
 * `base` is the value both started from (what was last written), `ours` this
 * window's, `theirs` the one written meanwhile. Objects merge key by key, and
 * lists of objects with ids (nodes, edges, blocks, snippets) item by item, so
 * changes to different parts never clash. A value both changed differently is
 * a conflict: `theirs` is kept (it is already written), and the caller decides
 * how to keep `ours` too.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type JsonObject = { [key: string]: Json }
type Identified = JsonObject & { id: string }

export interface Merged<T> {
  value: T
  /** Places both sides changed differently, e.g. `flow.nodes[n1].title`. */
  conflicts: string[]
}

export interface MergeOptions {
  /**
   * For lists of items with ids: a copy of `ours` (with a new id) to keep next
   * to `theirs` when both changed an item differently. Without it, the item's
   * conflicting values are `theirs`.
   */
  copy?: (item: Identified) => Identified
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isIdentified = (value: unknown): value is Identified => isObject(value) && typeof value.id === 'string'

/** Whether every item has a distinct string id, so a list can be merged item by item. */
function isIdList(list: unknown[]): list is Identified[] {
  const ids = new Set<string>()
  for (const item of list) {
    if (!isIdentified(item) || ids.has(item.id)) return false
    ids.add(item.id)
  }
  return true
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((item, i) => deepEqual(item, b[i]))
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length && keys.every(key => key in b && deepEqual(a[key], b[key]))
  }
  return false
}

const sameSequence = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i])

/**
 * The order of `keep`'s ids after both sides may have rearranged a list: ours
 * if only we moved things, else theirs, with what only the other side has
 * placed after the item it follows there (at the end if it was added there last).
 */
export function mergeOrder(base: readonly string[], ours: readonly string[], theirs: readonly string[], keep: ReadonlySet<string>): string[] {
  const inAll = (list: readonly string[]) => {
    const others = [base, ours, theirs].map(other => new Set(other))
    return list.filter(id => others.every(set => set.has(id)))
  }
  const theirsMoved = !sameSequence(inAll(base), inAll(theirs))
  const [primary, secondary] = theirsMoved ? [theirs, ours] : [ours, theirs]
  const result = primary.filter(id => keep.has(id))
  const placed = new Set(result)
  const inPrimary = new Set(primary)
  secondary.forEach((id, index) => {
    if (placed.has(id) || !keep.has(id)) return
    placed.add(id)
    if (secondary.slice(index + 1).every(later => !inPrimary.has(later))) {
      result.push(id)
      return
    }
    let at = 0
    for (let before = index - 1; before >= 0; before--) {
      const found = result.indexOf(secondary[before]!)
      if (found !== -1) {
        at = found + 1
        break
      }
    }
    result.splice(at, 0, id)
  })
  // Anything kept that neither list has (it can't happen for lists from one source) goes last.
  for (const id of keep) if (!placed.has(id)) result.push(id)
  return result
}

function mergeLists(base: Identified[], ours: Identified[], theirs: Identified[], path: string, conflicts: string[], options: MergeOptions): Identified[] {
  const byId = (list: Identified[]) => new Map(list.map(item => [item.id, item]))
  const [b, o, t] = [byId(base), byId(ours), byId(theirs)]
  const merged = new Map<string, Identified>()
  const copies = new Map<string, Identified>()
  for (const id of new Set([...o.keys(), ...t.keys()])) {
    const [mine, other, original] = [o.get(id), t.get(id), b.get(id)]
    if (!mine || !other) {
      const kept = mine ?? other!
      // Added on one side, or deleted on one side and left alone on the other.
      // An item deleted on one side but changed on the other is kept, changes and all.
      if (!original || !deepEqual(original, kept)) merged.set(id, kept)
      continue
    }
    const before = conflicts.length
    const item = merge(original, mine, other, `${path}[${id}]`, conflicts, options) as Identified
    if (options.copy && conflicts.length > before) {
      merged.set(id, other)
      copies.set(id, options.copy(mine))
    } else {
      merged.set(id, item)
    }
  }
  const order = mergeOrder(base.map(i => i.id), ours.map(i => i.id), theirs.map(i => i.id), new Set(merged.keys()))
  return order.flatMap((id) => {
    const copy = copies.get(id)
    return copy ? [merged.get(id)!, copy] : [merged.get(id)!]
  })
}

function merge(base: Json | undefined, ours: Json | undefined, theirs: Json | undefined, path: string, conflicts: string[], options: MergeOptions): Json | undefined {
  if (deepEqual(ours, theirs) || deepEqual(base, theirs)) return ours
  if (deepEqual(base, ours)) return theirs
  if (isObject(ours) && isObject(theirs)) {
    const original = isObject(base) ? base : {}
    const result: JsonObject = {}
    for (const key of new Set([...Object.keys(theirs), ...Object.keys(ours)])) {
      const value = merge(original[key], ours[key], theirs[key], path ? `${path}.${key}` : key, conflicts, options)
      if (value !== undefined) result[key] = value
    }
    return result
  }
  if (Array.isArray(ours) && Array.isArray(theirs) && isIdList(ours) && isIdList(theirs)) {
    const original = Array.isArray(base) && isIdList(base) ? base : []
    return mergeLists(original, ours, theirs, path, conflicts, options)
  }
  conflicts.push(path || '(whole value)')
  return theirs
}

/** Merges this window's changes (`ours`) and another's (`theirs`), both made to `base`. */
export function merge3<T>(base: T, ours: T, theirs: T, options: MergeOptions = {}): Merged<T> {
  const conflicts: string[] = []
  const value = merge(base as Json, ours as Json, theirs as Json, '', conflicts, options) as T
  return { value, conflicts }
}

const isList = Array.isArray

/**
 * Makes `target` (e.g. a session in the store) equal to `source` in place,
 * keeping the objects that didn't change, and items of id lists by their id,
 * so editors showing them aren't rebuilt.
 */
export function reconcile(target: object, source: object): void {
  if (isList(target) && isList(source)) {
    const current = target as unknown[]
    let next: unknown[]
    if (isIdList(current) && isIdList(source)) {
      const existing = new Map(current.map(item => [item.id, item]))
      next = source.map((item) => {
        const kept = existing.get(item.id)
        if (!kept) return item
        reconcile(kept, item)
        return kept
      })
    } else {
      if (deepEqual(current, source)) return
      next = source
    }
    if (next.length !== current.length || next.some((item, i) => item !== current[i])) current.splice(0, current.length, ...next)
    return
  }
  const object = target as Record<string, unknown>
  const from = source as Record<string, unknown>
  for (const key of Object.keys(object)) {
    if (!(key in from)) Reflect.deleteProperty(object, key)
  }
  for (const [key, value] of Object.entries(from)) {
    const current = object[key]
    const bothLists = isList(current) && isList(value)
    const bothObjects = isObject(current) && isObject(value)
    if (bothLists || bothObjects) reconcile(current as object, value as object)
    else if (!deepEqual(current, value)) object[key] = value
  }
}
