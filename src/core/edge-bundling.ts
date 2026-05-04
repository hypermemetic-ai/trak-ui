// Hierarchical edge bundling — Holten 2006.
//
// For each non-containment edge (depends_on, blocks, relates_to, ...) we
// build a control polyline by walking from source up to the lowest common
// ancestor in the containment tree and back down to target. The control
// polyline then gets blended with a straight source→target line by Holten's
// beta coefficient (eq. 1) to produce a curve that hugs the tree backbone
// without forcing every edge to traverse every ancestor.
//
// The blended polyline is then sampled along a uniform cubic B-spline to
// produce a smooth render-ready point list. The renderer (Canvas 2D
// overlay) walks `points` with moveTo / lineTo per edge.
//
// Pure TS, no rendering / DOM. Computes once at layout time; the overlay
// re-projects coordinates per frame using Sigma's graphToViewport.

import type { GraphData, GraphEdge } from './graph'

export interface BundleOptions {
  /**
   * Bundling strength. Holten recommends 0.85.
   *  - beta = 0 → straight source-to-target line (no bundling)
   *  - beta = 1 → control polyline used unchanged (hugs tree exactly)
   */
  beta: number
  /** Number of sample points along each B-spline. */
  segments: number
}

const DEFAULTS: BundleOptions = {
  beta: 0.85,
  segments: 20,
}

export interface BundledEdge {
  fromId: string
  toId: string
  kind: string
  /** Sampled polyline approximating the smoothed B-spline. */
  points: Array<{ x: number; y: number }>
}

/**
 * Bundle every non-containment edge in `graph`.
 *
 * Edges where source and target are not connected through the tree (they
 * have no LCA — different forests) are still emitted as a straight 2-point
 * polyline, so the renderer can draw them too.
 */
export function bundleEdges(
  graph: GraphData,
  opts?: Partial<BundleOptions>,
): BundledEdge[] {
  const o: BundleOptions = { ...DEFAULTS, ...opts }
  // Pre-compute depth and parent chain index for fast LCA. We could share
  // this across calls but bundleEdges runs once per layout so a single pass
  // here keeps the surface small.
  const depth = new Map<string, number>()
  const computeDepth = (id: string): number => {
    const cached = depth.get(id)
    if (cached !== undefined) return cached
    const node = graph.byId.get(id)
    if (!node || !node.parentId) {
      depth.set(id, 0)
      return 0
    }
    // Iterative climb to handle very deep trees without recursion.
    let cursor: string | null = id
    const stack: string[] = []
    while (cursor !== null) {
      const cached2 = depth.get(cursor)
      if (cached2 !== undefined) {
        // Unwind.
        let d = cached2
        while (stack.length) {
          d += 1
          depth.set(stack.pop()!, d)
        }
        return depth.get(id) ?? d
      }
      stack.push(cursor)
      const n = graph.byId.get(cursor)
      cursor = n ? n.parentId : null
    }
    // Fully unwound, root depth = 0.
    let d = 0
    while (stack.length) {
      depth.set(stack.pop()!, d)
      d += 1
    }
    return depth.get(id) ?? 0
  }

  for (const node of graph.nodes) computeDepth(node.id)

  const out: BundledEdge[] = []
  for (const edge of graph.edges) {
    if (edge.kind === 'contains') continue
    const bundled = buildBundledEdge(graph, edge, depth, o)
    if (bundled) out.push(bundled)
  }
  return out
}

function buildBundledEdge(
  graph: GraphData,
  edge: GraphEdge,
  depth: Map<string, number>,
  o: BundleOptions,
): BundledEdge | null {
  const from = graph.byId.get(edge.fromId)
  const to = graph.byId.get(edge.toId)
  if (!from || !to) return null

  // Self-loop or zero-length: emit a single-point polyline that the renderer
  // can choose to skip.
  if (edge.fromId === edge.toId) {
    return {
      fromId: edge.fromId,
      toId: edge.toId,
      kind: edge.kind,
      points: [{ x: from.x, y: from.y }],
    }
  }

  const lca = lowestCommonAncestor(graph, edge.fromId, edge.toId, depth)
  if (!lca) {
    // No shared ancestor (different roots in the forest). Straight line.
    return {
      fromId: edge.fromId,
      toId: edge.toId,
      kind: edge.kind,
      points: [
        { x: from.x, y: from.y },
        { x: to.x, y: to.y },
      ],
    }
  }

  // Build raw control polyline: source → ancestors up to LCA → ancestors
  // down to target. pathFrom is leaf→LCA inclusive. pathTo is leaf→LCA
  // inclusive. Concatenate: pathFrom + reverse(pathTo without LCA).
  const control: { x: number; y: number }[] = []
  for (const id of lca.pathFrom) {
    const n = graph.byId.get(id)
    if (n) control.push({ x: n.x, y: n.y })
  }
  // Skip the LCA in pathTo (already included via pathFrom's last entry).
  for (let i = lca.pathTo.length - 2; i >= 0; i--) {
    const n = graph.byId.get(lca.pathTo[i]!)
    if (n) control.push({ x: n.x, y: n.y })
  }

  if (control.length < 2) {
    return {
      fromId: edge.fromId,
      toId: edge.toId,
      kind: edge.kind,
      points: [
        { x: from.x, y: from.y },
        { x: to.x, y: to.y },
      ],
    }
  }

  // Apply Holten's beta interpolation to interior control points.
  const N = control.length - 1
  const start = control[0]!
  const end = control[N]!
  const blended: { x: number; y: number }[] = new Array(control.length)
  blended[0] = start
  blended[N] = end
  for (let i = 1; i < N; i++) {
    const c = control[i]!
    const t = i / N
    const sx = start.x + t * (end.x - start.x)
    const sy = start.y + t * (end.y - start.y)
    blended[i] = {
      x: o.beta * c.x + (1 - o.beta) * sx,
      y: o.beta * c.y + (1 - o.beta) * sy,
    }
  }

  // Smooth via uniform cubic B-spline sampling.
  const points = sampleBSpline(blended, o.segments)
  return {
    fromId: edge.fromId,
    toId: edge.toId,
    kind: edge.kind,
    points,
  }
}

/**
 * Lowest common ancestor in the containment tree.
 *
 * Returns paths from each endpoint up to (and including) the LCA. The
 * `lca` field is the common ancestor id. `pathFrom` walks fromId→...→LCA,
 * `pathTo` walks toId→...→LCA. Returns null if the two ids do not share
 * an ancestor (different forests, or one of them is detached).
 */
export function lowestCommonAncestor(
  graph: GraphData,
  fromId: string,
  toId: string,
  depthCache?: Map<string, number>,
): { lca: string; pathFrom: string[]; pathTo: string[] } | null {
  // Build parent paths up to root for both sides.
  const fromChain: string[] = chainToRoot(graph, fromId)
  const toChain: string[] = chainToRoot(graph, toId)
  if (fromChain.length === 0 || toChain.length === 0) return null

  // Use the depth cache if provided, else compute from chain length (root
  // is at depth 0 and chain[chain.length - 1] is the root).
  const depthFrom = depthCache?.get(fromId) ?? fromChain.length - 1
  const depthTo = depthCache?.get(toId) ?? toChain.length - 1

  // Walk both chains up by index until ancestors match. Fast path: chains
  // already include the full path so we can walk them directly.
  const fromSet = new Set(fromChain)
  let lca: string | null = null
  for (const id of toChain) {
    if (fromSet.has(id)) {
      lca = id
      break
    }
  }
  if (lca === null) return null

  // Truncate both chains so they end at the LCA inclusive.
  const pathFrom: string[] = []
  for (const id of fromChain) {
    pathFrom.push(id)
    if (id === lca) break
  }
  const pathTo: string[] = []
  for (const id of toChain) {
    pathTo.push(id)
    if (id === lca) break
  }

  // Suppress lint about unused depths (they're an optional perf hint).
  void depthFrom
  void depthTo

  return { lca, pathFrom, pathTo }
}

function chainToRoot(graph: GraphData, id: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  let cursor: string | null = id
  while (cursor !== null) {
    if (seen.has(cursor)) break // cycle guard
    seen.add(cursor)
    out.push(cursor)
    const node = graph.byId.get(cursor)
    cursor = node ? node.parentId : null
  }
  return out
}

// ─── Uniform cubic B-spline sampling ──────────────────────────────────────

/**
 * Sample a uniform cubic B-spline through the given control points.
 *
 * For p < 4 control points we duplicate endpoints so the spline still
 * passes through (or near) the start and end. Output has roughly `segments`
 * points; total returned length is segments + 1 to include the endpoint.
 */
function sampleBSpline(
  control: Array<{ x: number; y: number }>,
  segments: number,
): Array<{ x: number; y: number }> {
  if (control.length === 0) return []
  if (control.length === 1) return [control[0]!]
  if (control.length === 2) {
    // Just interpolate linearly so callers get a polyline of the right size.
    const out: Array<{ x: number; y: number }> = []
    const a = control[0]!
    const b = control[1]!
    for (let i = 0; i <= segments; i++) {
      const t = i / segments
      out.push({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) })
    }
    return out
  }

  // Triple the endpoints so the curve passes through them (clamped uniform).
  const cps: Array<{ x: number; y: number }> = []
  cps.push(control[0]!, control[0]!)
  for (const c of control) cps.push(c)
  cps.push(control[control.length - 1]!, control[control.length - 1]!)

  // Number of cubic segments = cps.length - 3.
  const numSegments = cps.length - 3
  const samplesPerSeg = Math.max(1, Math.ceil(segments / numSegments))
  const out: Array<{ x: number; y: number }> = []
  for (let s = 0; s < numSegments; s++) {
    const p0 = cps[s]!
    const p1 = cps[s + 1]!
    const p2 = cps[s + 2]!
    const p3 = cps[s + 3]!
    const stepCount = s === numSegments - 1 ? samplesPerSeg + 1 : samplesPerSeg
    for (let i = 0; i < stepCount; i++) {
      const t = i / samplesPerSeg
      out.push(uniformCubicBSpline(p0, p1, p2, p3, t))
    }
  }
  return out
}

/**
 * Uniform cubic B-spline basis evaluation at parameter t in [0, 1] for a
 * single 4-control-point window. Standard formulation:
 *
 *   B0(t) = (1 - t)^3 / 6
 *   B1(t) = (3t^3 - 6t^2 + 4) / 6
 *   B2(t) = (-3t^3 + 3t^2 + 3t + 1) / 6
 *   B3(t) = t^3 / 6
 */
function uniformCubicBSpline(
  p0: { x: number; y: number },
  p1: { x: number; y: number },
  p2: { x: number; y: number },
  p3: { x: number; y: number },
  t: number,
): { x: number; y: number } {
  const t2 = t * t
  const t3 = t2 * t
  const b0 = (1 - 3 * t + 3 * t2 - t3) / 6
  const b1 = (4 - 6 * t2 + 3 * t3) / 6
  const b2 = (1 + 3 * t + 3 * t2 - 3 * t3) / 6
  const b3 = t3 / 6
  return {
    x: b0 * p0.x + b1 * p1.x + b2 * p2.x + b3 * p3.x,
    y: b0 * p0.y + b1 * p1.y + b2 * p2.y + b3 * p3.y,
  }
}
