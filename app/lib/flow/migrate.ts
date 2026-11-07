/**
 * Flows from format v4 could have Parallel and Join nodes. Paths now run at the
 * same time wherever an output has several edges, and meet wherever several
 * edges lead into a node, so:
 *
 * - a Parallel node with branches is replaced by edges from whatever led into
 *   it straight to each branch;
 * - a Parallel node "for each item" becomes a Loop running its iterations at
 *   the same time, with the branch's way into the Join leading back to it;
 * - a Join is replaced by edges straight to what came after it, which takes
 *   over its waiting and conversation settings.
 *
 * References to a Join's output are rewritten where they can be: by branch
 * name to the node of that name, otherwise to `inputs` of what came after.
 */
import { createId } from '../blocks'
import { createMergeSettings, type Flow, type FlowEdge, type FlowNode, type LoopNode } from './types'

interface ParallelNodeV4 {
  kind: 'parallel'
  id: string
  key: string
  title: string
  position: FlowNode['position']
  parentId: string | null
  mode: 'branches' | 'map'
  branches: { id: string, label: string }[]
  items: string
}

interface JoinNodeV4 {
  kind: 'join'
  id: string
  key: string
  wait: 'all' | 'first'
  keepConversation: boolean
}

export interface LegacyFlow extends Omit<Flow, 'nodes'> {
  nodes: (FlowNode | ParallelNodeV4 | JoinNodeV4)[]
}

/** Marks a branch name taken from a Join's output while rewriting (a private-use character). */
const MARK = ''

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Rewrites text in every string field of a node, but not its identity. */
function rewriteStrings(value: unknown, rewrite: (text: string) => string, top = true): unknown {
  if (typeof value === 'string') return rewrite(value)
  if (Array.isArray(value)) return value.map(item => rewriteStrings(item, rewrite, false))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      top && ['id', 'key', 'kind', 'parentId'].includes(key) ? [key, item] : [key, rewriteStrings(item, rewrite, false)]))
  }
  return value
}

/** The first Join reached from `start` along flow edges, if any. */
function firstJoin(nodes: LegacyFlow['nodes'], edges: FlowEdge[], start: string): JoinNodeV4 | undefined {
  const seen = new Set<string>()
  const queue = [start]
  while (queue.length) {
    const id = queue.shift()!
    if (seen.has(id)) continue
    seen.add(id)
    const node = nodes.find(n => n.id === id)
    if (node?.kind === 'join') return node
    queue.push(...edges.filter(edge => edge.source === id && edge.sourceHandle !== 'ctx').map(edge => edge.target))
  }
  return undefined
}

export function migrateParallelNodes(flow: LegacyFlow): Flow {
  if (!flow.nodes.some(node => node.kind === 'parallel' || node.kind === 'join')) return flow as Flow
  let nodes = [...flow.nodes]
  let edges = [...flow.edges]
  const rewrites: [RegExp, string][] = []
  const keys = new Set(nodes.map(node => node.key))
  const keyOf = (id: string) => nodes.find(node => node.id === id)?.key

  for (const parallel of nodes.filter((node): node is ParallelNodeV4 => node.kind === 'parallel')) {
    if (parallel.mode === 'map') {
      const each = edges.find(edge => edge.source === parallel.id && edge.sourceHandle === 'each')
      const join = each && firstJoin(nodes, edges, each.target)
      const loop: LoopNode = {
        kind: 'loop',
        id: parallel.id,
        key: parallel.key,
        title: parallel.title,
        position: parallel.position,
        parentId: parallel.parentId,
        mode: 'forEach',
        count: 3,
        condition: '',
        items: parallel.items,
        max: 10_000,
        parallel: true,
        merge: createMergeSettings()
      }
      edges = edges.map(edge => edge.source === parallel.id && edge.sourceHandle === 'each' ? { ...edge, sourceHandle: 'body' } : edge)
      if (join) {
        loop.merge = { wait: join.wait, keepMessages: join.keepConversation }
        const after = edges.filter(edge => edge.source === join.id && edge.sourceHandle === 'out')
        edges = edges
          .filter(edge => edge.source !== join.id)
          .map(edge => edge.target === join.id ? { ...edge, id: createId(), target: parallel.id } : edge)
        edges.push(...after.map(edge => ({ ...edge, id: createId(), source: parallel.id, sourceHandle: 'done' })))
        rewrites.push([new RegExp(`\\bnodes\\.${escape(join.key)}\\.output\\b`, 'g'), `nodes.${parallel.key}.output`])
        nodes = nodes.filter(node => node.id !== join.id)
      }
      nodes = nodes.map(node => node.id === parallel.id ? loop : node)
      continue
    }
    // Branches: whatever led into the Parallel node leads straight to every branch.
    const branches = parallel.branches.flatMap(branch => edges.filter(edge => edge.source === parallel.id && edge.sourceHandle === branch.id))
    const incoming = edges.filter(edge => edge.target === parallel.id)
    edges = edges.filter(edge => edge.source !== parallel.id && edge.target !== parallel.id)
    for (const into of incoming) {
      for (const branch of branches) edges.push({ id: createId(), source: into.source, sourceHandle: into.sourceHandle, target: branch.target })
    }
    nodes = nodes.filter(node => node.id !== parallel.id)
  }

  for (const join of nodes.filter((node): node is JoinNodeV4 => node.kind === 'join')) {
    const after = edges.filter(edge => edge.source === join.id && edge.sourceHandle === 'out')
    const incoming = edges.filter(edge => edge.target === join.id)
    edges = edges.filter(edge => edge.source !== join.id && edge.target !== join.id)
    for (const into of incoming) {
      for (const out of after) edges.push({ ...into, id: createId(), target: out.target })
    }
    const next = after[0] && nodes.find(node => node.id === after[0]!.target)
    if (next && 'merge' in next) next.merge = { wait: join.wait, keepMessages: join.keepConversation }
    const target = after[0] ? keyOf(after[0].target) : undefined
    rewrites.push([new RegExp(`\\bnodes\\.${escape(join.key)}\\.output\\.([A-Za-z_]\\w*)`, 'g'), `${MARK}$1`])
    if (target) rewrites.push([new RegExp(`\\bnodes\\.${escape(join.key)}\\.output\\b`, 'g'), `nodes.${target}.inputs`])
    nodes = nodes.filter(node => node.id !== join.id)
  }

  const rewrite = (text: string) => {
    let out = text
    for (const [pattern, replacement] of rewrites) out = out.replace(pattern, replacement)
    // A branch name that is also a node's key reads that node's output.
    return out.replace(new RegExp(`${MARK}(\\w+)`, 'g'), (_, name: string) => keys.has(name) ? `nodes.${name}.output` : `inputs`)
  }
  return {
    ...flow,
    nodes: (rewrites.length ? nodes.map(node => rewriteStrings(node, rewrite)) : nodes) as FlowNode[],
    edges
  }
}
