// DAG-LAB/icicle — proportional partition.
// trak plan: 5cbda139-7d19-4dbc-8575-78ad6cf1de76
//
// UX thesis: structure as strata. The top row splits the full width among
// top-level nodes by subtree weight; each expanded node's children
// partition exactly its width on the row below. Depth is literal vertical
// depth; proportion is honest.

import {
  buildVisibleGraph,
  type DagLayout,
  type PlacedNode,
  type Pt,
  type VisibleGraph,
} from '../layout'
import type { LayoutInput } from './types'

const ROW_H = 46
const ROW_GAP = 4
const TILE_GAP = 3

export function computeIcicle(input: LayoutInput): DagLayout {
  const g = buildVisibleGraph(input.index, input.open, input.showArchived, input.edges)
  const nodes = new Map<string, PlacedNode>()

  const weight = (gr: VisibleGraph, id: string): number => {
    if (!gr.expanded.has(id)) return Math.max(1, gr.subtreeSize(id))
    let total = 0
    for (const c of gr.childrenOf(id)) total += weight(gr, c.id)
    return Math.max(1, total)
  }

  const W = Math.max(640, input.viewportW)
  let maxDepth = 0

  const place = (id: string, x: number, w: number, depth: number): void => {
    maxDepth = Math.max(maxDepth, depth)
    const y = depth * (ROW_H + ROW_GAP)
    const rect = { x, y, w: Math.max(10, w - TILE_GAP), h: ROW_H }
    nodes.set(id, { rel: rect, abs: rect, expanded: g.expanded.has(id), fill: true })
    if (!g.expanded.has(id)) return
    const kids = g.childrenOf(id)
    const total = kids.reduce((acc, k) => acc + weight(g, k.id), 0) || 1
    let cx = x
    for (const k of kids) {
      const kw = (w * weight(g, k.id)) / total
      place(k.id, cx, kw, depth + 1)
      cx += kw
    }
  }

  const tops = g.nodes.filter((n) => g.depth.get(n.id) === 0)
  const total = tops.reduce((acc, t) => acc + weight(g, t.id), 0) || 1
  let x = 0
  for (const t of tops) {
    const tw = (W * weight(g, t.id)) / total
    place(t.id, x, tw, 0)
    x += tw
  }

  return {
    nodes,
    routes: new Map<string, Pt[]>(),
    containment: [], // adjacency carries containment
    rootSize: { w: W, h: (maxDepth + 1) * (ROW_H + ROW_GAP) },
    edgeMode: 'overlay',
  }
}
