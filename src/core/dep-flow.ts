// Dependency flow walker — pure TS over the typed facet client.
//
// Given a focal facet id, BFS in both directions over `depends_on` edges and
// return a layered DAG. Layer 0 is the focal; negative layers are upstream
// (things the focal depends on, must finish first); positive layers are
// downstream (things that depend on the focal, unblock when it finishes).
//
// This module is intentionally view-agnostic — it produces a small typed
// graph that any renderer can consume. The flow view does layout itself
// because the structure is so constrained (layered DAG of ~5–50 nodes).

import type { TrakConnection } from './connection'

/** A node in the focal's dependency neighborhood. */
export interface FlowNode {
  id: string
  title: string
  status: string
  /** 0 = focal, negative = upstream (focal depends on this), positive =
   *  downstream (this depends on focal). The minimum-absolute-value layer
   *  wins on ties — the closer-to-focal a node is, the more salient it is. */
  layer: number
}

/** A directional `depends_on` edge. `from depends_on to`. */
export interface FlowEdge {
  fromId: string
  toId: string
  kind: 'depends_on'
}

export interface FlowGraph {
  focal: FlowNode | null
  nodes: FlowNode[]
  edges: FlowEdge[]
  /** Ids on the longest open chain through the focal — these are the
   *  bottleneck path. Includes the focal if it's open. */
  criticalPath: Set<string>
}

export interface LoadFlowOpts {
  /** Hard cap on BFS depth in either direction. Default 20 — large enough
   *  for any realistic dep chain, small enough to bound work on cycles. */
  maxDepth?: number
  /** When false, only walk one hop in each direction (immediate neighbors).
   *  Default true — show the full transitive chain. */
  transitive?: boolean
}

/**
 * Load the dependency flow centered on `focalId`.
 *
 * Walks `depends_on` edges via `facet.links`. Two BFS passes:
 *   - upstream:   follow `outgoing` edges (focal → X means X is upstream)
 *   - downstream: follow `incoming` edges (Y → focal means Y is downstream)
 *
 * Each visited node is fetched via `facet.get` for its title/status. Errors
 * on individual facet fetches are swallowed — a missing detail just means
 * that node won't render, not that the whole flow fails.
 */
export async function loadFlow(
  conn: TrakConnection,
  focalId: string,
  opts?: LoadFlowOpts,
): Promise<FlowGraph> {
  const transitive = opts?.transitive ?? true
  const maxDepth = opts?.maxDepth ?? (transitive ? 20 : 1)

  const nodes = new Map<string, FlowNode>()
  const edges: FlowEdge[] = []
  const edgeSeen = new Set<string>()

  const addEdge = (from: string, to: string): void => {
    const key = `${from}|${to}`
    if (edgeSeen.has(key)) return
    edgeSeen.add(key)
    edges.push({ fromId: from, toId: to, kind: 'depends_on' })
  }

  const fetchNode = async (id: string, layer: number): Promise<FlowNode | null> => {
    const existing = nodes.get(id)
    if (existing) {
      // Closer-to-focal layer wins (smaller |layer|).
      if (Math.abs(layer) < Math.abs(existing.layer)) existing.layer = layer
      return existing
    }
    try {
      for await (const ev of conn.facet.get(id)) {
        if (ev.type === 'facet_detail') {
          const f = ev.facet
          const node: FlowNode = { id, title: f.title, status: f.status, layer }
          nodes.set(id, node)
          return node
        }
      }
    } catch {
      // Swallow — caller gets a partial graph, not an exception.
    }
    return null
  }

  const focalNode = await fetchNode(focalId, 0)
  if (!focalNode) {
    return { focal: null, nodes: [], edges: [], criticalPath: new Set() }
  }

  // Upstream BFS — follow outgoing depends_on edges.
  // Each edge has from=current, to=upstream-thing. Upstream is layer-1.
  const upQueue: Array<{ id: string; layer: number }> = [
    { id: focalId, layer: 0 },
  ]
  const upVisited = new Set<string>([focalId])
  while (upQueue.length > 0) {
    const next = upQueue.shift()
    if (!next) break
    const { id, layer } = next
    if (Math.abs(layer) >= maxDepth) continue
    try {
      for await (const ev of conn.facet.links(id, 'outgoing', 'depends_on')) {
        if (ev.type !== 'link_detail') continue
        const e = ev.edge
        addEdge(e.fromId, e.toId)
        if (!upVisited.has(e.toId)) {
          upVisited.add(e.toId)
          await fetchNode(e.toId, layer - 1)
          upQueue.push({ id: e.toId, layer: layer - 1 })
        }
      }
    } catch {
      // Swallow per-node failures.
    }
  }

  // Downstream BFS — follow incoming depends_on edges.
  // Each edge has from=downstream-thing, to=current. Downstream is layer+1.
  const downQueue: Array<{ id: string; layer: number }> = [
    { id: focalId, layer: 0 },
  ]
  const downVisited = new Set<string>([focalId])
  while (downQueue.length > 0) {
    const next = downQueue.shift()
    if (!next) break
    const { id, layer } = next
    if (Math.abs(layer) >= maxDepth) continue
    try {
      for await (const ev of conn.facet.links(id, 'incoming', 'depends_on')) {
        if (ev.type !== 'link_detail') continue
        const e = ev.edge
        addEdge(e.fromId, e.toId)
        if (!downVisited.has(e.fromId)) {
          downVisited.add(e.fromId)
          await fetchNode(e.fromId, layer + 1)
          downQueue.push({ id: e.fromId, layer: layer + 1 })
        }
      }
    } catch {
      // Swallow per-node failures.
    }
  }

  const criticalPath = computeCriticalPath(Array.from(nodes.values()), edges)

  return {
    focal: focalNode,
    nodes: Array.from(nodes.values()),
    edges,
    criticalPath,
  }
}

/**
 * Find the longest chain of OPEN (non-done) nodes in the flow graph,
 * following `depends_on` edges from upstream → downstream. The result is
 * the set of node ids on the bottleneck path — what's blocking everything
 * else from finishing.
 *
 * Edges are `from depends_on to`, so traversal direction in this DAG is
 * to → from (downstream of `to` is `from`). We walk backwards from each
 * node finding the longest open chain.
 */
function computeCriticalPath(
  nodes: FlowNode[],
  edges: FlowEdge[],
): Set<string> {
  // Adjacency: for each node, what does it have as downstream?
  // edge {from, to} means `from depends_on to`, i.e. `from` is downstream
  // of `to` in execution order. So traversal: to → from.
  const downstreamOf = new Map<string, string[]>()
  for (const e of edges) {
    const list = downstreamOf.get(e.toId) ?? []
    list.push(e.fromId)
    downstreamOf.set(e.toId, list)
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]))
  const cache = new Map<string, { depth: number; next: string | null }>()
  // Stack-based DFS to avoid blowing the call stack on long chains.
  const longest = (start: string): { depth: number; next: string | null } => {
    if (cache.has(start)) return cache.get(start)!
    const stack: string[] = [start]
    const order: string[] = []
    const seen = new Set<string>()
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!
      if (seen.has(top)) {
        stack.pop()
        order.push(top)
        continue
      }
      seen.add(top)
      const kids = downstreamOf.get(top) ?? []
      for (const k of kids) {
        if (!cache.has(k) && !seen.has(k)) stack.push(k)
      }
      // If all kids are already cached or seen, finalize on next iteration.
      const allReady = kids.every((k) => cache.has(k) || seen.has(k))
      if (allReady) {
        stack.pop()
        order.push(top)
      }
    }
    for (const id of order) {
      const n = nodeById.get(id)
      const isOpen = n ? n.status !== 'done' : false
      const ownDepth = isOpen ? 1 : 0
      let best: { depth: number; next: string | null } = {
        depth: ownDepth,
        next: null,
      }
      for (const k of downstreamOf.get(id) ?? []) {
        const c = cache.get(k)
        if (!c) continue
        const total = ownDepth + c.depth
        if (total > best.depth) best = { depth: total, next: k }
      }
      cache.set(id, best)
    }
    return cache.get(start)!
  }

  let bestStart: string | null = null
  let bestDepth = 0
  for (const n of nodes) {
    const r = longest(n.id)
    if (r.depth > bestDepth) {
      bestDepth = r.depth
      bestStart = n.id
    }
  }

  const path = new Set<string>()
  let cur: string | null = bestStart
  // Cap walk length to node count to defend against any cycle that survived
  // the BFS visited-set (defensive — depends_on is supposed to be a DAG).
  let steps = nodes.length + 1
  while (cur && steps-- > 0) {
    path.add(cur)
    const r = cache.get(cur)
    cur = r?.next ?? null
  }
  return path
}
