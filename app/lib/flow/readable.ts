/**
 * Values as plain text for a model to read, used where structured output is
 * written to memory: `{ "mood": "calm", "topics": ["tea", "rain"] }` becomes
 *
 *   Mood: calm
 *   Topics: tea, rain
 *
 * instead of JSON, which costs tokens on quotes and braces and reads worse.
 */

/** `favouriteColour`, `favourite_colour` → "Favourite colour". */
export function fieldLabel(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase()
  return words ? words[0]!.toUpperCase() + words.slice(1) : name
}

const isEmpty = (value: unknown) =>
  value === null || value === undefined || value === ''
  || (Array.isArray(value) && value.every(isEmpty))
  || (isPlainObject(value) && Object.values(value).every(isEmpty))

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isScalar = (value: unknown) => !Array.isArray(value) && !isPlainObject(value)

function scalar(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'boolean') return value ? 'yes' : 'no'
  return String(value)
}

const indent = (text: string) => text.split('\n').map(line => `  ${line}`).join('\n')

function lines(value: unknown): string {
  if (isScalar(value)) return scalar(value)
  if (Array.isArray(value)) {
    const items = value.filter(item => !isEmpty(item))
    // Short single-line items read best on one line.
    if (items.every(item => isScalar(item) && !scalar(item).includes('\n')) && items.map(scalar).join(', ').length <= 80) {
      return items.map(scalar).join(', ')
    }
    return items.map(item => `- ${lines(item).replace(/\n/g, '\n  ')}`).join('\n')
  }
  return Object.entries(value as Record<string, unknown>)
    .filter(([, field]) => !isEmpty(field))
    .map(([name, field]) => {
      const text = lines(field)
      return text.includes('\n') || isPlainObject(field) || text.startsWith('- ')
        ? `${fieldLabel(name)}:\n${indent(text)}`
        : `${fieldLabel(name)}: ${text}`
    })
    .join('\n')
}

/** Plain text for any value; strings are kept as they are. */
export function readableText(value: unknown): string {
  if (typeof value === 'string') return value
  if (isEmpty(value)) return ''
  return lines(unwrap(value))
}

/**
 * Strips objects with a single field (`{ "items": [...] }`), which schemas
 * need around a list but which carry no meaning of their own.
 */
export function unwrap(value: unknown): unknown {
  let current = value
  while (isPlainObject(current)) {
    const fields = Object.values(current)
    if (fields.length !== 1 || isScalar(fields[0])) break
    current = fields[0]
  }
  return current
}

/**
 * What a value saves to memory as: a list gives one entry per item (each its
 * own fact to recall), anything else a single entry. Wrappers are dropped.
 */
export function memoryEntries(value: unknown): string[] {
  const inner = unwrap(value)
  const items = Array.isArray(inner) ? inner : [inner]
  return items.map(item => readableText(item).trim()).filter(Boolean)
}
