// Layout dispatcher for the trak graph.
//
// Three layout kinds:
//  - tree   → Buchheim O(n) tidy tree (core/tree-layout.ts). Best for
//             reading the containment hierarchy directly.
//  - radial → Concentric rings around each root, angular wedges sized by
//             leaf count. Compact overview for many small subtrees.
//  - force  → graphology-layout-forceatlas2. Organic clusters; ignores
//             hierarchy entirely. Useful when cross-tree links dominate.
//
// All three mutate `data.nodes` x/y in place; callers re-build the
// graphology Graph from the now-positioned nodes.

import Graph from 'graphology'
import forceAtlas2 from 'graphology-layout-forceatlas2'
import type { GraphData, GraphNode } from './graph'
import { layoutTree, type TreeLayoutOptions, buildTreeStructure } from './tree-layout'

export type LayoutKind = 'tree' | 'radial' | 'force'

export interface RadialLayoutOptions {
  /** Initial radius of the innermost ring (depth 0 root sits at center). */
  rootRadius?: number
  /** Distance between successive rings. */
  ringSpacing?: number
}

export interface ForceLayoutOptions {
  /** Number of force-atlas iterations; more = more relaxed. */
  iterations?: number
  /** Gravity towards origin. Higher = tighter clustering. */
  gravity?: number
}

export interface LayoutParams {
  tree?: Partial<TreeLayoutOptions>
  radial?: RadialLayoutOptions
  force?: ForceLayoutOptions
}

export function applyLayout(
  kind: LayoutKind,
  data: GraphData,
  params?: LayoutParams,
): void {
  switch (kind) {
    case 'tree':
      return layoutTree(data, params?.tree)
    case 'radial':
      return layoutRadial(data, params?.radial)
    case 'force':
      return layoutForce(data, params?.force)
  }
}

// ─── Radial ───────────────────────────────────────────────────────────────
//
// "Constellation" mode: when the loaded graph is essentially flat (the common
// case at scope-store maxDepth: 0 — either N roots, or one root + its direct
// children), arrange every node in a single evenly-spaced ring around the
// origin. This is the layout the graph view defaults to, and it's what the
// user actually sees 99% of the time.
//
// Fallback (deeper trees): the historical multi-disk layout — each root gets
// its own concentric-ring disk, laid out side-by-side. Kept for cases where
// the graph happens to carry more than one level of hierarchy (e.g. after
// repeated lazy expansions in the tree view spilling into the graph data).

function layoutRadial(
  data: GraphData,
  opts?: RadialLayoutOptions,
): void {
  const rootRadius = opts?.rootRadius ?? 0
  const ringSpacing = opts?.ringSpacing ?? 800

  const { roots, children } = buildTreeStructure(data)

  // ── Constellation case ────────────────────────────────────────────────
  // Detect "flat scope": no node in the data has a grandparent inside the
  // loaded set. That covers both:
  //   - workspace scope: many roots, no children → single ring
  //   - drilled scope:   1 root + N direct children → root at centre,
  //                       children in a ring (the natural reading)
  if (isFlatScope(roots, children)) {
    if (roots.length === 1) {
      const kids = children.get(roots[0]!.id) ?? []
      if (kids.length > 0) {
        layoutCentreAndRing(data, roots[0]!, kids, ringSpacing)
        return
      }
    }
    layoutSingleRing(data, ringSpacing)
    return
  }

  // Pre-compute leaf counts per subtree iteratively (post-order via
  // explicit stack — recursion would be fine here too at trak scales).
  const leafCount = new Map<string, number>()
  const computeLeaves = (rootId: string): void => {
    type Frame = { id: string; visited: boolean }
    const stack: Frame[] = [{ id: rootId, visited: false }]
    while (stack.length) {
      const frame = stack[stack.length - 1]!
      const kids = children.get(frame.id) ?? []
      if (!frame.visited) {
        frame.visited = true
        for (const k of kids) stack.push({ id: k.id, visited: false })
      } else {
        stack.pop()
        if (kids.length === 0) {
          leafCount.set(frame.id, 1)
        } else {
          let total = 0
          for (const k of kids) total += leafCount.get(k.id) ?? 1
          leafCount.set(frame.id, total)
        }
      }
    }
  }
  for (const r of roots) computeLeaves(r.id)

  // Compute the maximum depth of each root subtree so we can size the
  // disk radius and pick the next cursor position.
  const subtreeMaxDepth = (rootId: string): number => {
    let maxDepth = 0
    type Frame = { id: string; depth: number }
    const stack: Frame[] = [{ id: rootId, depth: 0 }]
    while (stack.length) {
      const f = stack.pop()!
      if (f.depth > maxDepth) maxDepth = f.depth
      const kids = children.get(f.id) ?? []
      for (const k of kids) stack.push({ id: k.id, depth: f.depth + 1 })
    }
    return maxDepth
  }

  // Side-by-side disks. cursorX is the x of the next root centre.
  let cursorX = 0
  const placed = new Set<string>()

  for (const root of roots) {
    const maxDepth = subtreeMaxDepth(root.id)
    const diskRadius = rootRadius + maxDepth * ringSpacing

    // Place root at its centre.
    root.x = cursorX
    root.y = 0
    placed.add(root.id)

    // Assign wedges starting at full circle [0, 2π].
    type Frame = {
      id: string
      depth: number
      thetaStart: number
      thetaEnd: number
    }
    const queue: Frame[] = [
      { id: root.id, depth: 0, thetaStart: 0, thetaEnd: Math.PI * 2 },
    ]
    while (queue.length) {
      const frame = queue.shift()!
      const kids = children.get(frame.id) ?? []
      if (kids.length === 0) continue

      const totalLeaves = kids.reduce(
        (sum, k) => sum + (leafCount.get(k.id) ?? 1),
        0,
      )
      let theta = frame.thetaStart
      const span = frame.thetaEnd - frame.thetaStart

      for (const child of kids) {
        const share = (leafCount.get(child.id) ?? 1) / totalLeaves
        const childSpan = span * share
        const childTheta = theta + childSpan / 2
        const r = rootRadius + (frame.depth + 1) * ringSpacing
        child.x = cursorX + r * Math.cos(childTheta)
        child.y = r * Math.sin(childTheta)
        placed.add(child.id)
        queue.push({
          id: child.id,
          depth: frame.depth + 1,
          thetaStart: theta,
          thetaEnd: theta + childSpan,
        })
        theta += childSpan
      }
    }

    // Advance cursor past this disk + gap.
    cursorX += diskRadius * 2 + ringSpacing
  }

  // Park unplaced (orphan) nodes in a row below.
  let orphanX = 0
  const orphanY = -ringSpacing * 2
  for (const node of data.nodes) {
    if (placed.has(node.id)) continue
    node.x = orphanX
    node.y = orphanY
    orphanX += ringSpacing
  }
}

/**
 * "Flat scope" = at most one level of containment exists in the loaded data.
 * If roots have no grandchildren, the whole graph is either roots-only or
 * one root + its direct children — both of which look great as a single ring.
 */
function isFlatScope(
  roots: GraphNode[],
  children: Map<string, GraphNode[]>,
): boolean {
  for (const root of roots) {
    const kids = children.get(root.id) ?? []
    for (const k of kids) {
      const grandkids = children.get(k.id) ?? []
      if (grandkids.length > 0) return false
    }
  }
  return true
}

/**
 * Drilled-scope layout: the scope root sits at origin, its direct children
 * fan out in a ring. Containment edges then read as natural spokes from
 * centre, instead of long chords across an outer ring.
 */
function layoutCentreAndRing(
  data: GraphData,
  root: GraphNode,
  kids: GraphNode[],
  ringSpacing: number,
): void {
  root.x = 0
  root.y = 0
  const N = kids.length
  // Match the single-ring radius scale so the visual weight is similar.
  const radius = Math.max(ringSpacing * 2.5, (ringSpacing * (N + 1)) / 6)
  const sorted = [...kids].sort((a, b) => a.id.localeCompare(b.id))
  for (let i = 0; i < N; i++) {
    const theta = (Math.PI * 2 * i) / N - Math.PI / 2
    sorted[i]!.x = radius * Math.cos(theta)
    sorted[i]!.y = radius * Math.sin(theta)
  }
  // Park anything else (stragglers / orphans) just below the ring.
  for (const n of data.nodes) {
    if (n === root) continue
    if (kids.includes(n)) continue
    n.x = 0
    n.y = radius + ringSpacing
  }
}

/**
 * Place every loaded node on a single evenly-spaced ring centred at origin.
 * Ordering: roots first (sorted by id for determinism), then their children
 * grouped by parent. This keeps siblings adjacent, which makes the
 * containment edges read as short tangents instead of long chords across
 * the ring.
 *
 * The ring radius scales with N so labels never overlap: `ringSpacing` per
 * ~6 nodes, with a sensible floor.
 */
function layoutSingleRing(data: GraphData, ringSpacing: number): void {
  const N = data.nodes.length
  if (N === 0) return
  if (N === 1) {
    data.nodes[0]!.x = 0
    data.nodes[0]!.y = 0
    return
  }

  // Order: parents before their children, siblings adjacent.
  const ordered: GraphNode[] = []
  const placed = new Set<string>()
  const childrenOf = new Map<string, GraphNode[]>()
  for (const n of data.nodes) {
    if (n.parentId && data.byId.has(n.parentId)) {
      const arr = childrenOf.get(n.parentId) ?? []
      arr.push(n)
      childrenOf.set(n.parentId, arr)
    }
  }
  // Roots first (anything without a parent in the loaded set).
  const roots = data.nodes.filter(
    (n) => !n.parentId || !data.byId.has(n.parentId),
  )
  // Determinism — facet ids are stable.
  roots.sort((a, b) => a.id.localeCompare(b.id))
  for (const r of roots) {
    ordered.push(r)
    placed.add(r.id)
    const kids = childrenOf.get(r.id) ?? []
    kids.sort((a, b) => a.id.localeCompare(b.id))
    for (const k of kids) {
      if (!placed.has(k.id)) {
        ordered.push(k)
        placed.add(k.id)
      }
    }
  }
  // Catch any stragglers (shouldn't happen for flat scope, but be safe).
  for (const n of data.nodes) {
    if (!placed.has(n.id)) ordered.push(n)
  }

  // Radius: aim for ~6 nodes per ringSpacing of arc, with a floor so even
  // small N (3-4 roots) doesn't cluster in the centre.
  const radius = Math.max(ringSpacing * 2.5, (ringSpacing * N) / 6)
  for (let i = 0; i < ordered.length; i++) {
    const theta = (Math.PI * 2 * i) / ordered.length - Math.PI / 2
    ordered[i]!.x = radius * Math.cos(theta)
    ordered[i]!.y = radius * Math.sin(theta)
  }
}

// ─── Force-directed ───────────────────────────────────────────────────────
//
// Use graphology-layout-forceatlas2. Build a temporary Graph with random
// initial positions and undirected edges from data.edges, run the relaxer
// for `iterations` steps, then write x/y back to data.nodes.

function layoutForce(
  data: GraphData,
  opts?: ForceLayoutOptions,
): void {
  const iterations = opts?.iterations ?? 200
  const gravity = opts?.gravity ?? 1

  if (data.nodes.length === 0) return

  const g = new Graph()
  // Random initial positions in [-500, 500] so atlas2 has something to
  // relax. Using deterministic seed-ish coordinates would be marginally
  // nicer for screenshot stability but at trak scales (~137 nodes) the
  // final layout is stable enough.
  for (const n of data.nodes) {
    g.addNode(n.id, {
      x: (Math.random() - 0.5) * 1000,
      y: (Math.random() - 0.5) * 1000,
    })
  }
  // De-dupe edges; force atlas only needs an undirected adjacency.
  const seen = new Set<string>()
  for (const e of data.edges) {
    const key = e.fromId < e.toId
      ? `${e.fromId}|${e.toId}`
      : `${e.toId}|${e.fromId}`
    if (seen.has(key)) continue
    seen.add(key)
    if (e.fromId === e.toId) continue
    if (!g.hasNode(e.fromId) || !g.hasNode(e.toId)) continue
    if (g.hasEdge(e.fromId, e.toId)) continue
    try {
      g.addEdge(e.fromId, e.toId)
    } catch {
      // ignore self-loops / parallel rejections
    }
  }

  forceAtlas2.assign(g, {
    iterations,
    settings: {
      gravity,
      scalingRatio: 10,
      strongGravityMode: false,
      barnesHutOptimize: data.nodes.length > 200,
      slowDown: 1,
    },
  })

  for (const n of data.nodes) {
    const attrs = g.getNodeAttributes(n.id) as { x: number; y: number }
    n.x = attrs.x
    n.y = attrs.y
  }
}

// Re-export for callers that want the GraphNode type.
export type { GraphNode }
