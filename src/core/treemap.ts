// Squarified treemap layout (Bruls, Huijsing, van Wijk 2000).
//
// Pure TS, no DOM. Lays out a hierarchy of facets as nested rectangles whose
// areas are proportional to subtree weight. The output is a flat array of
// rectangles ordered by depth so renderers can draw containers before their
// children (children paint over parents, giving the nested look).
//
// Algorithm summary:
// 1. Build a tree from `graph.byId` using the parent_id chain. With rootId=null
//    we treat all parentId=null nodes as siblings under a virtual root.
// 2. Compute weights post-order: leaves = 1 (or opts.weight), interior = sum
//    of children weights. (We do NOT add the node's own weight to its subtotal
//    — interior nodes don't have intrinsic area, only their children do.)
// 3. Recurse: for every interior node with rectangle (x,y,w,h), reserve a
//    title strip of `titleHeight` along the top, shrink by `padding` on every
//    side, then squarify the children inside the resulting inner rect.
//
// The squarify step packs children one strip at a time, choosing strip
// orientation (along the shorter side) to keep aspect ratios close to 1.
// The "worst" aspect ratio of a candidate row is computed via the classic
// Bruls test:  worst = max(w² · max / sum² , sum² / (w² · min))
// where w is the strip's short-edge length, and max/min/sum are the row's
// child weights converted to area units.
//
// We are not pulling in d3 just for one ~150-line algorithm; this file is the
// whole implementation.

import type { GraphData, GraphNode } from './graph'

export interface TreemapRect {
  id: string
  title: string
  status: string
  parentId: string | null
  depth: number
  x: number
  y: number
  w: number
  h: number
  weight: number
}

export interface TreemapOptions {
  width: number
  height: number
  /** Padding (px) inside each non-leaf rectangle to nest children. */
  padding: number
  /** Height (px) of the title strip at top of each non-leaf. */
  titleHeight: number
  /** Optional per-leaf weight. Defaults to 1. */
  weight?: (node: GraphNode) => number
}

interface TreeNode {
  /** Underlying graph node, or null for the virtual root. */
  node: GraphNode | null
  children: TreeNode[]
  /** Sum of leaf weights in this subtree. */
  weight: number
}

/**
 * Layout the (sub)graph rooted at `rootId` as a squarified treemap.
 *
 * If rootId is null, treats every parentId=null node as a sibling under a
 * single virtual root and lays them all out together.
 *
 * Returns a flat list of rectangles, ordered by depth (shallowest first), so
 * renderers can paint containers before their children.
 */
export function layoutTreemap(
  graph: GraphData,
  rootId: string | null,
  opts: TreemapOptions,
): TreemapRect[] {
  const weightFn = opts.weight ?? ((): number => 1)

  // ── Step 1: build the tree ──────────────────────────────────────────────
  // Index every node's children up-front so the recursion is O(n).
  const childrenById = new Map<string | null, GraphNode[]>()
  for (const n of graph.nodes) {
    const pid = n.parentId ?? null
    const bucket = childrenById.get(pid) ?? []
    bucket.push(n)
    childrenById.set(pid, bucket)
  }

  const buildTree = (node: GraphNode | null): TreeNode => {
    const id = node?.id ?? null
    const childGraphNodes = childrenById.get(id) ?? []
    const children = childGraphNodes
      .filter((c) => graph.byId.has(c.id))
      .map((c) => buildTree(c))
    let weight: number
    if (children.length === 0) {
      weight = node ? Math.max(0, weightFn(node)) : 0
    } else {
      weight = children.reduce((acc, c) => acc + c.weight, 0)
    }
    // Guard against zero-weight subtrees so they still get a sliver and don't
    // collapse to NaN in area math. A subtree of all-zero leaves is rare but
    // possible if the user supplies a custom weight fn.
    if (weight <= 0) weight = 1e-6
    return { node, children, weight }
  }

  let root: TreeNode
  if (rootId === null) {
    root = buildTree(null)
  } else {
    const rootGraphNode = graph.byId.get(rootId)
    if (!rootGraphNode) return []
    root = buildTree(rootGraphNode)
  }

  // ── Step 2: recursive layout ────────────────────────────────────────────
  const rects: TreemapRect[] = []

  // Push the root rect first if it represents a real node so the caller can
  // see the outer container. The virtual root (rootId=null) has no rect; we
  // jump straight to its children inside the full canvas.
  const rootRect = { x: 0, y: 0, w: opts.width, h: opts.height }
  if (root.node) {
    rects.push({
      id: root.node.id,
      title: root.node.title,
      status: root.node.status,
      parentId: root.node.parentId,
      depth: 0,
      x: rootRect.x,
      y: rootRect.y,
      w: rootRect.w,
      h: rootRect.h,
      weight: root.weight,
    })
  }

  const layoutChildren = (
    parent: TreeNode,
    rect: { x: number; y: number; w: number; h: number },
    depth: number,
  ): void => {
    if (parent.children.length === 0) return
    // Reserve title strip + padding for non-virtual containers. The virtual
    // root (depth=0 with no node) gets the full canvas.
    let inner = rect
    if (parent.node) {
      const titleH = Math.min(opts.titleHeight, rect.h * 0.5)
      const innerX = rect.x + opts.padding
      const innerY = rect.y + titleH + opts.padding
      const innerW = Math.max(0, rect.w - 2 * opts.padding)
      const innerH = Math.max(0, rect.h - titleH - 2 * opts.padding)
      inner = { x: innerX, y: innerY, w: innerW, h: innerH }
    }
    if (inner.w <= 0 || inner.h <= 0) return

    const placed = squarify(parent.children, inner)
    for (const p of placed) {
      rects.push({
        id: p.tn.node!.id,
        title: p.tn.node!.title,
        status: p.tn.node!.status,
        parentId: p.tn.node!.parentId,
        depth,
        x: p.x,
        y: p.y,
        w: p.w,
        h: p.h,
        weight: p.tn.weight,
      })
    }
    // Recurse for non-leaves.
    for (const p of placed) {
      if (p.tn.children.length > 0) {
        layoutChildren(p.tn, { x: p.x, y: p.y, w: p.w, h: p.h }, depth + 1)
      }
    }
  }

  // Children of the (real or virtual) root are placed at depth=1 if there's
  // a real outer container, otherwise depth=0.
  layoutChildren(root, rootRect, root.node ? 1 : 0)
  return rects
}

// ── Squarify ─────────────────────────────────────────────────────────────
// Based on Bruls et al. 2000, §3. Walks children sorted by weight desc and
// greedily packs them into strips; closes the current strip whenever adding
// the next child would worsen the worst aspect ratio.

interface Placed {
  tn: TreeNode
  x: number
  y: number
  w: number
  h: number
}

function squarify(
  children: TreeNode[],
  rect: { x: number; y: number; w: number; h: number },
): Placed[] {
  // Sort descending so big rectangles are placed first — keeps the layout
  // stable and the squarify ratio test meaningful.
  const sorted = [...children].sort((a, b) => b.weight - a.weight)

  const totalArea = rect.w * rect.h
  const totalWeight = sorted.reduce((acc, c) => acc + c.weight, 0)
  if (totalWeight <= 0 || totalArea <= 0) return []
  // Scale each child's weight to area so we can speak in pixel² units.
  const scale = totalArea / totalWeight
  const items = sorted.map((c) => ({ tn: c, area: c.weight * scale }))

  const placed: Placed[] = []
  // The "remaining" rect shrinks every time we close a row. Each row is laid
  // out along the SHORTER edge of the remaining rect (squarify property).
  let remaining = { ...rect }
  let row: typeof items = []

  // worst aspect ratio of a candidate row, given strip thickness w.
  // ratio = max( w²·max / sum² , sum² / (w²·min) )
  // We want a number close to 1; the row that minimises this is "squarer".
  const worstRatio = (r: typeof items, w: number): number => {
    if (r.length === 0 || w <= 0) return Infinity
    let sum = 0
    let mn = Infinity
    let mx = -Infinity
    for (const it of r) {
      sum += it.area
      if (it.area < mn) mn = it.area
      if (it.area > mx) mx = it.area
    }
    const w2 = w * w
    const s2 = sum * sum
    if (s2 === 0) return Infinity
    return Math.max((w2 * mx) / s2, s2 / (w2 * mn))
  }

  // Lay out a closed row inside `remaining`. The strip runs along the longer
  // axis of remaining (so its thickness is along the shorter axis). After
  // placing, advance `remaining` to exclude the strip we just used.
  const layoutRow = (r: typeof items): void => {
    if (r.length === 0) return
    const sum = r.reduce((acc, it) => acc + it.area, 0)
    const shortEdge = Math.min(remaining.w, remaining.h)
    const longEdge = Math.max(remaining.w, remaining.h)
    const stripThickness = sum / longEdge // pixels along the short axis
    const horizontal = remaining.w >= remaining.h
    // horizontal=true → strip runs left→right across the top of `remaining`.
    // horizontal=false → strip runs top→bottom along the left of `remaining`.
    let cursor = horizontal ? remaining.x : remaining.y
    for (const it of r) {
      if (horizontal) {
        const w = it.area / stripThickness
        placed.push({
          tn: it.tn,
          x: cursor,
          y: remaining.y,
          w,
          h: stripThickness,
        })
        cursor += w
      } else {
        const h = it.area / stripThickness
        placed.push({
          tn: it.tn,
          x: remaining.x,
          y: cursor,
          w: stripThickness,
          h,
        })
        cursor += h
      }
      void shortEdge // referenced for clarity; thickness comes from sum/longEdge
    }
    // Shrink the remaining rect.
    if (horizontal) {
      remaining = {
        x: remaining.x,
        y: remaining.y + stripThickness,
        w: remaining.w,
        h: remaining.h - stripThickness,
      }
    } else {
      remaining = {
        x: remaining.x + stripThickness,
        y: remaining.y,
        w: remaining.w - stripThickness,
        h: remaining.h,
      }
    }
  }

  for (const item of items) {
    const w = Math.min(remaining.w, remaining.h)
    if (w <= 0) break
    const candidate = [...row, item]
    const currentWorst = row.length === 0 ? Infinity : worstRatio(row, w)
    const candidateWorst = worstRatio(candidate, w)
    if (row.length === 0 || candidateWorst <= currentWorst) {
      // Adding the item improves (or starts) the row.
      row = candidate
    } else {
      // Close the current row and start a fresh one with `item`.
      layoutRow(row)
      row = [item]
    }
  }
  // Final row.
  if (row.length > 0) layoutRow(row)

  return placed
}
