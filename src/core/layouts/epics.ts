// DAG-LAB/epics — ownership columns.
// trak plan: 16d831ba-1a15-4641-9e5d-a1b06d21a126
//
// UX thesis: who owns what. One column per top-level epic, its visible
// descendants stacked beneath with depth indent — a newspaper layout of the
// portfolio where cross-epic dependencies are ribbons spanning columns,
// making coupling between feature areas impossible to miss.

import {
  buildVisibleGraph,
  cardSizeOf,
  type DagLayout,
  type PlacedNode,
  type LayoutZone,
  type Pt,
} from '../layout'
import type { LayoutInput } from './types'

const COL_GAP = 22
const INDENT = 20
const ROW_GAP = 8
const PAD = 14

export function computeEpics(input: LayoutInput): DagLayout {
  const g = buildVisibleGraph(input.index, input.open, input.showArchived, input.edges)
  const nodes = new Map<string, PlacedNode>()
  const zones: LayoutZone[] = []

  const tops = g.nodes.filter((n) => g.depth.get(n.id) === 0)
  let x = 0
  let maxH = 0

  for (const top of tops) {
    // Collect the epic's visible subtree in pre-order with relative depth.
    const stack: { id: string; d: number }[] = [{ id: top.id, d: 0 }]
    const column: { id: string; d: number }[] = []
    while (stack.length > 0) {
      const cur = stack.pop()!
      column.push(cur)
      if (g.expanded.has(cur.id)) {
        const kids = g.childrenOf(cur.id)
        for (let i = kids.length - 1; i >= 0; i--) {
          stack.push({ id: kids[i]!.id, d: cur.d + 1 })
        }
      }
    }
    let colW = 240
    for (const { id, d } of column) {
      colW = Math.max(colW, d * INDENT + cardSizeOf(input.sizes, g.byId.get(id)!).w)
    }
    colW += 2 * PAD

    let y = PAD
    for (const { id, d } of column) {
      const size = cardSizeOf(input.sizes, g.byId.get(id)!)
      const rect = { x: x + PAD + d * INDENT, y, w: size.w, h: size.h }
      nodes.set(id, { rel: rect, abs: rect, expanded: g.expanded.has(id) })
      y += size.h + ROW_GAP
    }
    zones.push({ label: '', rect: { x, y: 0, w: colW, h: 0 } }) // height patched
    maxH = Math.max(maxH, y + PAD)
    x += colW + COL_GAP
  }
  for (const z of zones) z.rect.h = maxH

  return {
    nodes,
    routes: new Map<string, Pt[]>(),
    containment: g.containment,
    rootSize: { w: Math.max(0, x - COL_GAP), h: maxH },
    edgeMode: 'overlay',
    zones,
  }
}
