/**
 * Constants: a Set node with "Constants" on isn't a step. It isn't connected,
 * and its values are worked out before the run starts and can be read from
 * every node as `const.<name>`, in templates and expressions alike.
 *
 * A value is text, so a sentence needs no quotes. A value that is just a number
 * is a number, and `{{ }}` gives any other value (`{{["red", "green"]}}`) or
 * one worked out from the run's input or earlier constants.
 */
import { renderValue } from './template'
import type { Flow, FlowNode, SetNode } from './types'

export const isConstants = (node: FlowNode): node is SetNode => node.kind === 'set' && node.constant

const NUMBER = /^-?\d+(?:\.\d+)?$/
const SINGLE_TAG = /^\{\{([\s\S]*)\}\}$/

/** One constant's value from its text. */
export function constantValue(text: string, scope: Record<string, unknown>): unknown {
  const trimmed = text.trim()
  if (NUMBER.test(trimmed)) return Number(trimmed)
  return renderValue(text, scope)
}

export class ConstantError extends Error {
  override name = 'ConstantError'
}

/**
 * Every constant in the flow, in order (constants nodes in the order they were
 * added, each top to bottom), so each can use the ones before it and `input`.
 */
export function evaluateConstants(flow: Flow, input: string): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  for (const node of flow.nodes) {
    if (!isConstants(node)) continue
    for (const assignment of node.assignments) {
      const name = assignment.name.trim()
      if (!name) continue
      try {
        values[name] = constantValue(assignment.expression, { input, const: values })
      } catch (error) {
        throw new ConstantError(`Constant “${name}” (in “${node.title.trim() || node.key}”): ${(error as Error).message}`)
      }
    }
  }
  return values
}

/** The names of the flow's constants, in order. */
export const constantNames = (flow: Flow): string[] =>
  flow.nodes.filter(isConstants).flatMap(node => node.assignments.map(a => a.name.trim()).filter(Boolean))

/** A variable's expression as a constant's text, when a Set node switches to constants. */
export function toConstantText(expression: string): string {
  const trimmed = expression.trim()
  if (!trimmed || NUMBER.test(trimmed)) return trimmed
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed === 'string') return parsed
  } catch {
    // Not a plain string literal.
  }
  return `{{${trimmed}}}`
}

/** A constant's text as a variable's expression, when a Set node switches back. */
export function toExpression(text: string): string {
  const trimmed = text.trim()
  if (!trimmed || NUMBER.test(trimmed)) return trimmed
  const single = SINGLE_TAG.exec(trimmed)
  if (single && !single[1]!.includes('{{')) return single[1]!.trim()
  return JSON.stringify(text)
}
