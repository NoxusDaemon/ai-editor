/**
 * Scoring the paths that meet at a segment: the model is shown each path's
 * output under a name and replies with a score and a reason for every one,
 * as JSON constrained by a schema built for those names. The segment's output
 * then says which path scored best, so a condition can branch on it:
 *
 *   nodes.judge.output.bestScore >= 8
 *   nodes.judge.output.best == "skeptic"
 *   nodes.judge.output.scores.optimist > nodes.judge.output.scores.skeptic
 */
import { formatValue } from './expression'
import { pathNames } from './graph'
import { schemaInstructions } from './json-schema'

/** One path's output, under the name it is scored by. */
export interface ScoredPath {
  /** The key of the step the path came from, made unique: `skeptic`, `draft`, `draft_2`. */
  name: string
  /** That step's title, to show the model. */
  title: string
  output: unknown
}

export interface ScoreOutput {
  /** Score of each path, by name. */
  scores: Record<string, number>
  /** Why each path got its score, by name. */
  reasons: Record<string, string>
  /** Path names, best first (ties keep the paths' order). */
  ranking: string[]
  /** Name of the best path. */
  best: string
  bestScore: number
  /** What the best path produced. */
  bestOutput: unknown
}

/** The paths' outputs with unique names: the key of the step each came from. */
export function scoredPaths(outputs: readonly unknown[], keys: readonly string[], titles: readonly string[]): ScoredPath[] {
  const names = pathNames(outputs.map((_, i) => keys[i] ?? ''))
  return outputs.map((output, i) => ({ name: names[i]!, title: titles[i] || names[i]!, output }))
}

/** Whole-number bounds, low to high. */
export function scoreRange(min: number, max: number): { min: number, max: number } {
  const low = Math.round(Number.isFinite(min) ? min : 1)
  const high = Math.round(Number.isFinite(max) ? max : 10)
  return low < high ? { min: low, max: high } : { min: Math.min(low, high), max: Math.min(low, high) + 1 }
}

/** The JSON Schema of a reply scoring `paths`: `{ <name>: { reason, score } }` for each. */
export function scoreSchema(paths: readonly ScoredPath[], min: number, max: number): Record<string, unknown> {
  const range = scoreRange(min, max)
  const entry = {
    type: 'object',
    // The reason first, so the model thinks before it scores.
    properties: {
      reason: { type: 'string' },
      score: { type: 'integer', minimum: range.min, maximum: range.max }
    },
    required: ['reason', 'score'],
    additionalProperties: false
  }
  return {
    type: 'object',
    properties: Object.fromEntries(paths.map(path => [path.name, entry])),
    required: paths.map(path => path.name),
    additionalProperties: false
  }
}

/** The message asking the model to score `paths`, placed just before the segment's own messages. */
export function scoreRequest(paths: readonly ScoredPath[], min: number, max: number): string {
  const range = scoreRange(min, max)
  const parts = paths.map(path => `### ${path.name}${path.title !== path.name ? ` (${path.title})` : ''}\n${formatValue(path.output).trim() || '(nothing)'}`)
  return [
    `Score each of these from ${range.min} (worst) to ${range.max} (best), with a short reason for each score.`,
    parts.join('\n\n'),
    schemaInstructions(scoreSchema(paths, range.min, range.max))
  ].join('\n\n')
}

/** The segment's output, from a reply that matches `scoreSchema(paths)`. */
export function scoreOutput(reply: Record<string, unknown>, paths: readonly ScoredPath[]): ScoreOutput {
  const scores: Record<string, number> = {}
  const reasons: Record<string, string> = {}
  for (const path of paths) {
    const entry = reply[path.name] as { score?: unknown, reason?: unknown } | undefined
    scores[path.name] = typeof entry?.score === 'number' ? entry.score : 0
    reasons[path.name] = typeof entry?.reason === 'string' ? entry.reason : ''
  }
  const ranking = paths.map(path => path.name).sort((a, b) => scores[b]! - scores[a]!)
  const best = ranking[0] ?? ''
  return {
    scores,
    reasons,
    ranking,
    best,
    bestScore: scores[best] ?? 0,
    bestOutput: paths.find(path => path.name === best)?.output ?? null
  }
}
