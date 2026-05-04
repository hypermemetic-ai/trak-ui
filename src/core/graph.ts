// Framework-free graph data layer for the trak graph view.
//
// Loads facets + edges from the trak server, runs a Fruchterman-Reingold
// force-directed layout, and exposes filter/connected-component helpers.
// Everything here is pure TS — no SolidJS, no DOM. Renderer + components
// consume this via plain function calls.

import type { TrakConnection } from './connection'
import type { TrakEvent, Facet, Edge } from '../lib/trak/refs/types'

export interface GraphNode {
  id: string
  title: string
  status: string
  childCount: number
  parentId: string | null
  // Layout coordinates. Sigma owns layout now (forceAtlas2 inside the
  // sigma-renderer module); these fields are kept on the type so existing
  // graph-loader code compiles, but they are unused at runtime.
  x: number
  y: number
  vx: number
  vy: number
  fixed: boolean
}

export type EdgeKind = 'depends_on' | 'blocks' | 'relates_to' | 'contains' | string

export interface GraphEdge {
  fromId: string
  toId: string
  kind: EdgeKind
}

export interface GraphData {
  nodes: GraphNode[]
  edges: GraphEdge[]
  byId: Map<string, GraphNode>
}

export interface LoadGraphOptions {
  rootId?: string
  maxDepth?: number
}

export interface LayoutOptions {
  width: number
  height: number
  iterations?: number
}

// ─── Loading ──────────────────────────────────────────────────────────────

/**
 * Walk the facet hierarchy and collect all nodes + edges.
 *
 * Strategy: if rootId is given, use facet.tree(rootId) which already returns
 * the full subtree. Otherwise, list roots (parent_id = null), then recursively
 * list children. Containment is recorded as a parent_id relationship; explicit
 * link edges are fetched per-facet via facet.links.
 */
export async function loadGraph(
  conn: TrakConnection,
  opts: LoadGraphOptions = {},
): Promise<GraphData> {
  const nodes: GraphNode[] = []
  const byId = new Map<string, GraphNode>()
  const edges: GraphEdge[] = []
  const seen = new Set<string>()

  const addFacet = (
    id: string,
    title: string,
    status: string,
    parentId: string | null,
    childCount: number,
  ): void => {
    if (seen.has(id)) {
      // Update fields if we have richer info now.
      const existing = byId.get(id)
      if (existing) {
        if (parentId !== null) existing.parentId = parentId
        if (childCount > existing.childCount) existing.childCount = childCount
      }
      return
    }
    seen.add(id)
    const node: GraphNode = {
      id,
      title,
      status,
      childCount,
      parentId,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      fixed: false,
    }
    nodes.push(node)
    byId.set(id, node)
  }

  // Either start from a given root, or list all roots. In both cases we walk
  // breadth-first so we get accurate parent_id wiring (facet_summary events
  // don't carry parentId — we track it on the walk frame).
  if (opts.rootId) {
    // Insert the root node itself first by fetching its detail.
    try {
      for await (const ev of conn.facet.get(opts.rootId)) {
        const summary = facetSummaryFromEvent(ev)
        if (summary) {
          addFacet(summary.id, summary.title, summary.status, summary.parentId, summary.childCount)
          break
        }
      }
    } catch {
      // Non-fatal: if get() fails, walkChildren will still load the subtree.
    }
    await walkChildren(conn, opts.rootId, addFacet, opts.maxDepth ?? Infinity)
  } else {
    await walkRoots(conn, addFacet, opts.maxDepth ?? Infinity)
  }

  // Containment edges: derive from parent_id field.
  for (const node of nodes) {
    if (node.parentId && byId.has(node.parentId)) {
      edges.push({ fromId: node.parentId, toId: node.id, kind: 'contains' })
    }
  }

  // Explicit link edges: fetch per-facet. Dedupe via key set.
  // Track total vs in-scope counts so we can tell at a glance whether
  // bundling has anything to bundle (the trak DB itself currently emits
  // zero non-containment links — see [trak/loader] in the browser console).
  const seenEdge = new Set<string>()
  let totalLinks = 0
  let droppedLinks = 0
  for (const node of nodes) {
    try {
      for await (const ev of conn.facet.links(node.id, 'out', null)) {
        const edge = edgeFromEvent(ev)
        if (!edge) continue
        totalLinks++
        const key = `${edge.fromId}|${edge.kind}|${edge.toId}`
        if (seenEdge.has(key)) continue
        seenEdge.add(key)
        // Drop edges to nodes we don't have loaded.
        if (!byId.has(edge.toId) || !byId.has(edge.fromId)) {
          droppedLinks++
          continue
        }
        edges.push(edge)
      }
    } catch {
      // Per-facet links() failure is non-fatal; just skip.
    }
  }
  // eslint-disable-next-line no-console
  console.log('[trak/loader] cross-tree links: server emitted', totalLinks,
    'in-scope:', edges.filter((e) => e.kind !== 'contains').length,
    'dropped (off-graph target):', droppedLinks)

  return { nodes, edges, byId }
}

interface FacetMini {
  id: string
  title: string
  status: string
  parentId: string | null
  childCount: number
}

function facetSummaryFromEvent(ev: TrakEvent): FacetMini | null {
  switch (ev.type) {
    case 'facet_summary':
      return {
        id: ev.id,
        title: ev.title,
        status: ev.status,
        parentId: null, // facet_summary doesn't carry parentId; resolved by walk caller.
        childCount: ev.childCount,
      }
    case 'facet_created':
    case 'facet_updated':
    case 'facet_detail': {
      const f = ev.facet as Facet
      return {
        id: f.id,
        title: f.title,
        status: f.status,
        parentId: f.parentId ?? null,
        childCount: 0,
      }
    }
    default:
      return null
  }
}

function edgeFromEvent(ev: TrakEvent): GraphEdge | null {
  switch (ev.type) {
    case 'link_created':
    case 'link_detail': {
      const e = ev.edge as Edge
      return { fromId: e.fromId, toId: e.toId, kind: e.kind }
    }
    default:
      return null
  }
}

async function walkRoots(
  conn: TrakConnection,
  addFacet: (
    id: string,
    title: string,
    status: string,
    parentId: string | null,
    childCount: number,
  ) => void,
  maxDepth: number,
): Promise<void> {
  // Recursive walk: each level lists children of the parent. We need parentId
  // for containment edges, but facet.list streams facet_summary which lacks it.
  // So we track parentId in the walk frame itself.
  type Frame = { parentId: string | null; depth: number }
  const queue: Frame[] = [{ parentId: null, depth: 0 }]
  while (queue.length) {
    const frame = queue.shift()!
    if (frame.depth > maxDepth) continue
    const childIds: { id: string; childCount: number }[] = []
    for await (const ev of conn.facet.list(frame.parentId)) {
      const summary = facetSummaryFromEvent(ev)
      if (summary) {
        addFacet(summary.id, summary.title, summary.status, frame.parentId, summary.childCount)
        if (summary.childCount > 0) {
          childIds.push({ id: summary.id, childCount: summary.childCount })
        }
      }
    }
    for (const c of childIds) {
      queue.push({ parentId: c.id, depth: frame.depth + 1 })
    }
  }
}

/**
 * Same shape as walkRoots, but starts from a specific parent. Depth is
 * counted from the given root, so depth 0 = root's direct children.
 */
async function walkChildren(
  conn: TrakConnection,
  rootId: string,
  addFacet: (
    id: string,
    title: string,
    status: string,
    parentId: string | null,
    childCount: number,
  ) => void,
  maxDepth: number,
): Promise<void> {
  type Frame = { parentId: string; depth: number }
  const queue: Frame[] = [{ parentId: rootId, depth: 0 }]
  while (queue.length) {
    const frame = queue.shift()!
    if (frame.depth > maxDepth) continue
    const childIds: { id: string; childCount: number }[] = []
    for await (const ev of conn.facet.list(frame.parentId)) {
      const summary = facetSummaryFromEvent(ev)
      if (summary) {
        addFacet(summary.id, summary.title, summary.status, frame.parentId, summary.childCount)
        if (summary.childCount > 0) {
          childIds.push({ id: summary.id, childCount: summary.childCount })
        }
      }
    }
    for (const c of childIds) {
      queue.push({ parentId: c.id, depth: frame.depth + 1 })
    }
  }
}

/**
 * Walk the entire subtree rooted at rootId (or all roots if null).
 * Loads every descendant. Use sparingly — for trak today this is ~900 nodes
 * fetched via N facet.list round trips, so expect a few seconds. Used by the
 * treemap view, which needs the whole hierarchy at once.
 */
export async function loadFullSubtree(
  conn: TrakConnection,
  rootId: string | null,
): Promise<GraphData> {
  return loadGraph(conn, {
    rootId: rootId ?? undefined,
    maxDepth: Number.POSITIVE_INFINITY,
  })
}

// ─── Merge ────────────────────────────────────────────────────────────────

/**
 * Merge subtree `b` into graph `a`, returning a new GraphData. Used by lazy
 * expansion in the tree view so newly-fetched children of a node can be added
 * to the existing graph without losing what's already loaded.
 *
 * Rules:
 * - Nodes in `b` not present in `a` are appended.
 * - Nodes already in `a` keep their identity, but a missing parentId is filled
 *   in if `b` knows it (this happens when a node was discovered as a root-list
 *   summary and now reappears as a child with parent context).
 * - Edges are deduped by `${fromId}|${kind}|${toId}` and dropped if either
 *   endpoint is unknown after the merge.
 */
export function mergeGraph(a: GraphData, b: GraphData): GraphData {
  const nodes = [...a.nodes]
  const byId = new Map(a.byId)
  for (const n of b.nodes) {
    if (!byId.has(n.id)) {
      nodes.push(n)
      byId.set(n.id, n)
    } else {
      const existing = byId.get(n.id)!
      if (n.parentId && !existing.parentId) existing.parentId = n.parentId
      if (n.childCount > existing.childCount) existing.childCount = n.childCount
    }
  }

  const edgeKeys = new Set(a.edges.map((e) => `${e.fromId}|${e.kind}|${e.toId}`))
  const edges = [...a.edges]
  for (const e of b.edges) {
    const k = `${e.fromId}|${e.kind}|${e.toId}`
    if (!edgeKeys.has(k) && byId.has(e.fromId) && byId.has(e.toId)) {
      edges.push(e)
      edgeKeys.add(k)
    }
  }

  return { nodes, edges, byId }
}

// ─── Layout ───────────────────────────────────────────────────────────────
// The Fruchterman-Reingold layout that used to live here was removed when
// the renderer moved to Sigma.js + graphology-layout-forceatlas2. Layout is
// now run inside `sigma-renderer.mountSigma`. The LayoutOptions type stays
// exported in case other call-sites still type against it.

// ─── Filter ───────────────────────────────────────────────────────────────

/**
 * Match nodes by query. Supports substring on title (default), `status:value`,
 * and `label:value` (matches priority or tags via meta — limited since the
 * graph node doesn't carry meta; filtered subset only checks title+status).
 */
export function filterNodes(graph: GraphData, query: string): Set<string> {
  const matches = new Set<string>()
  const q = query.trim().toLowerCase()
  if (!q) return matches

  // Tokenize: each whitespace-separated chunk is an AND term.
  const terms = q.split(/\s+/).filter(Boolean)

  for (const node of graph.nodes) {
    if (terms.every((t) => matchTerm(node, t))) {
      matches.add(node.id)
    }
  }
  return matches
}

function matchTerm(node: GraphNode, term: string): boolean {
  if (term.startsWith('status:')) {
    return node.status.toLowerCase() === term.slice('status:'.length)
  }
  if (term.startsWith('label:')) {
    // GraphNode doesn't carry tags/labels in this view — fall back to title contains.
    return node.title.toLowerCase().includes(term.slice('label:'.length))
  }
  return node.title.toLowerCase().includes(term)
}

// ─── Connected component ──────────────────────────────────────────────────

export function connectedComponent(graph: GraphData, id: string): Set<string> {
  const out = new Set<string>()
  if (!graph.byId.has(id)) return out

  // Build adjacency (undirected) lazily.
  const adj = new Map<string, Set<string>>()
  for (const e of graph.edges) {
    if (!adj.has(e.fromId)) adj.set(e.fromId, new Set())
    if (!adj.has(e.toId)) adj.set(e.toId, new Set())
    adj.get(e.fromId)!.add(e.toId)
    adj.get(e.toId)!.add(e.fromId)
  }

  const stack = [id]
  while (stack.length) {
    const cur = stack.pop()!
    if (out.has(cur)) continue
    out.add(cur)
    const neighbors = adj.get(cur)
    if (neighbors) {
      for (const n of neighbors) {
        if (!out.has(n)) stack.push(n)
      }
    }
  }
  return out
}
