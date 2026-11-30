import { describe, expect, it } from 'vitest'
import { validateJson } from '~/lib/flow/json-schema'
import { scoredPaths, scoreOutput, scoreRange, scoreSchema } from '~/lib/flow/score'

describe('scoring paths', () => {
  it('names each path after the step it came from, keeping the names unique', () => {
    const paths = scoredPaths(['x', 'y', 'z'], ['draft', 'draft', ''], ['Draft', 'Draft', ''])
    expect(paths.map(path => path.name)).toEqual(['draft', 'draft_2', 'path_3'])
    expect(paths[2]!.title).toBe('path_3')
  })

  it('builds a schema that needs a whole-number score in range for every path', () => {
    const paths = scoredPaths(['x', 'y'], ['a', 'b'], ['A', 'B'])
    const schema = scoreSchema(paths, 1, 5)
    expect(validateJson({ a: { reason: 'ok', score: 3 }, b: { reason: 'ok', score: 5 } }, schema)).toEqual([])
    expect(validateJson({ a: { reason: 'ok', score: 6 }, b: { reason: 'ok', score: 1 } }, schema)).not.toEqual([])
    expect(validateJson({ a: { reason: 'ok', score: 2.5 }, b: { reason: 'ok', score: 1 } }, schema)).not.toEqual([])
    expect(validateJson({ a: { reason: 'ok', score: 3 } }, schema)).not.toEqual([])
  })

  it('ranks best first, keeping the paths’ order on a tie', () => {
    const paths = scoredPaths(['first', 'second', 'third'], ['a', 'b', 'c'], [])
    const output = scoreOutput({ a: { reason: '', score: 7 }, b: { reason: '', score: 9 }, c: { reason: '', score: 9 } }, paths)
    expect(output.ranking).toEqual(['b', 'c', 'a'])
    expect(output).toMatchObject({ best: 'b', bestScore: 9, bestOutput: 'second' })
  })

  it('keeps the range the right way round', () => {
    expect(scoreRange(1, 10)).toEqual({ min: 1, max: 10 })
    expect(scoreRange(3, 3)).toEqual({ min: 3, max: 4 })
    expect(scoreRange(8, 2)).toEqual({ min: 2, max: 3 })
  })
})
