// DAG-LAB/diagonal — dependency staircase.
// trak plan: 77fca35c-902e-4e66-af49-a5bc1fc0030e
//
// UX thesis: an adjacency-matrix-flavored audit view. Cards descend a
// diagonal staircase in tree pre-order; every dependency is a crisp
// orthogonal elbow dropping from the upstream row into the downstream
// card's column — crossings are explicit and countable.

import {
  buildVisibleGraph,
  cardSizeOf,
  type DagLayout,
  type PlacedNode,
  type Pt,
} from '../layout'
import type { LayoutInput } from './types'

const STEP_X = 36
const ROW_GAP = 10

export function computeDiagonal(input: LayoutInput): DagLayout {
  const g = buildVisibleGraph(input.index, input.open, input.showArchived, input.edges)
  const nodes = new Map<string, PlacedNode>()
  const routes = new Map<string, Pt[]>()

  let y = 0
  let width = 0
  const order = g.nodes // pre-order from the visible walk
  order.forEach((n, i) => {
    const size = cardSizeOf(input.sizes, n)
    const x = i * STEP_X
    nodes.set(n.id, {
      rel: { x, y, w: size.w, h: size.h },
      abs: { x, y, w: size.w, h: size.h },
      expanded: g.expanded.has(n.id),
    })
    width = Math.max(width, x + size.w)
    y += size.h + ROW_GAP
  })

  // Orthogonal elbows: leave the source's facing side at row height, run
  // to the target's column center, drop into the target's facing edge.
  const elbow = (aId: string, bId: string): Pt[] | null => {
    const a = nodes.get(aId)?.rel
    const b = nodes.get(bId)?.rel
    if (!a || !b) return null
    const bcx = b.x + Math.min(b.w / 2, 60)
    const acy = a.y + a.h / 2
    if (b.y > a.y) {
      // Downward: exit right edge (column grows rightward), drop into top.
      const exitX = bcx > a.x + a.w ? a.x + a.w : a.x
      return [
        { x: exitX, y: acy },
        { x: bcx, y: acy },
        { x: bcx, y: b.y },
      ]
    }
    // Upward dep: exit left edge, rise into the target's bottom.
    const exitX = bcx < a.x ? a.x : a.x + a.w
    return [
      { x: exitX, y: acy },
      { x: bcx, y: acy },
      { x: bcx, y: b.y + b.h },
    ]
  }

  for (const d of g.deps) {
    const r = elbow(d.up, d.down)
    if (r) routes.set(`${d.up}->${d.down}`, r)
  }
  for (const c of g.containment) {
    const r = elbow(c.p, c.c)
    if (r) routes.set(`contain:${c.p}->${c.c}`, r)
  }

  return {
    nodes,
    routes,
    containment: g.containment,
    rootSize: { w: width, h: Math.max(0, y - ROW_GAP) },
    edgeMode: 'overlay',
  }
}
