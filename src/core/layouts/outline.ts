// DAG-LAB/outline — indented outline + arc gutter.
// trak plan: 258711c1-f592-49be-b363-8ea8460cc9c7
//
// UX thesis: the most scannable DAG is a document. A single-column indented
// outline (tree pre-order, depth = indent) with dependencies drawn as nested
// bracket arcs in the right gutter — code-folding aesthetics for work.

import {
  buildVisibleGraph,
  cardSizeOf,
  type DagLayout,
  type PlacedNode,
  type Pt,
} from '../layout'
import type { LayoutInput } from './types'

const INDENT = 28
const ROW_GAP = 8
const LANE_W = 16
const GUTTER_PAD = 28

export function computeOutline(input: LayoutInput): DagLayout {
  const g = buildVisibleGraph(input.index, input.open, input.showArchived, input.edges)
  const nodes = new Map<string, PlacedNode>()
  const routes = new Map<string, Pt[]>()

  let y = 0
  let maxRight = 0
  const rowIndex = new Map<string, number>()
  g.nodes.forEach((n, i) => {
    const size = cardSizeOf(input.sizes, n)
    const x = (g.depth.get(n.id) ?? 0) * INDENT
    nodes.set(n.id, {
      rel: { x, y, w: size.w, h: size.h },
      abs: { x, y, w: size.w, h: size.h },
      expanded: g.expanded.has(n.id),
    })
    rowIndex.set(n.id, i)
    maxRight = Math.max(maxRight, x + size.w)
    y += size.h + ROW_GAP
  })

  // Gutter arcs: shorter spans hug the column; overlapping spans take
  // deeper lanes (greedy interval coloring).
  const gutterX = maxRight + GUTTER_PAD
  const spans = g.deps
    .map((d) => {
      const a = rowIndex.get(d.up)
      const b = rowIndex.get(d.down)
      if (a === undefined || b === undefined) return null
      return { ...d, lo: Math.min(a, b), hi: Math.max(a, b) }
    })
    .filter((s): s is NonNullable<typeof s> => s !== null)
    .sort((p, q) => p.hi - p.lo - (q.hi - q.lo))

  const laneEnds: { lo: number; hi: number }[][] = []
  const laneOf = (lo: number, hi: number): number => {
    for (let l = 0; l < laneEnds.length; l++) {
      if (laneEnds[l]!.every((s) => hi <= s.lo || lo >= s.hi)) {
        laneEnds[l]!.push({ lo, hi })
        return l
      }
    }
    laneEnds.push([{ lo, hi }])
    return laneEnds.length - 1
  }

  let gutterMax = gutterX
  for (const s of spans) {
    const lane = laneOf(s.lo, s.hi)
    const lx = gutterX + lane * LANE_W
    gutterMax = Math.max(gutterMax, lx)
    const a = nodes.get(s.up)!.rel
    const b = nodes.get(s.down)!.rel
    const ay = a.y + a.h / 2
    const by = b.y + b.h / 2
    routes.set(`${s.up}->${s.down}`, [
      { x: a.x + a.w, y: ay },
      { x: lx, y: ay },
      { x: lx, y: by },
      { x: b.x + b.w, y: by },
    ])
  }

  return {
    nodes,
    routes,
    containment: [], // indentation carries containment
    rootSize: { w: gutterMax + LANE_W, h: Math.max(0, y - ROW_GAP) },
    edgeMode: 'overlay',
  }
}
