// DAG-LAB/lanes — status swimlanes.
// trak plan: 27f85033-b3ec-4b7a-948d-67af8dffbff1
//
// UX thesis: a DAG-kanban hybrid. Vertical lanes by status make execution
// state the primary axis; dependencies visibly cross lanes when work is
// blocked across states. Within a lane, cards sort by topological depth so
// upstream work still floats toward the top.

import {
  buildVisibleGraph,
  cardSizeOf,
  type DagLayout,
  type PlacedNode,
  type LayoutZone,
  type Pt,
} from '../layout'
import type { LayoutInput } from './types'

const LANES = ['pending', 'ready', 'active', 'done', 'other'] as const
const LANE_GAP = 18
const LABEL_H = 34
const ROW_GAP = 10

export function computeLanes(input: LayoutInput): DagLayout {
  const g = buildVisibleGraph(input.index, input.open, input.showArchived, input.edges)
  const nodes = new Map<string, PlacedNode>()
  const zones: LayoutZone[] = []

  const laneOf = (status: string): string => {
    const s = status.toLowerCase()
    return (LANES as readonly string[]).includes(s) && s !== 'other' ? s : 'other'
  }

  // Topological depth over dep edges (longest path; cycle-safe).
  const ups = new Map<string, string[]>()
  for (const d of g.deps) {
    let arr = ups.get(d.down)
    if (!arr) ups.set(d.down, (arr = []))
    arr.push(d.up)
  }
  const depthMemo = new Map<string, number>()
  const topo = (id: string, seen: Set<string>): number => {
    const hit = depthMemo.get(id)
    if (hit !== undefined) return hit
    if (seen.has(id)) return 0
    seen.add(id)
    let d = 0
    for (const u of ups.get(id) ?? []) d = Math.max(d, topo(u, seen) + 1)
    depthMemo.set(id, d)
    return d
  }

  const byLane = new Map<string, typeof g.nodes>()
  for (const lane of LANES) byLane.set(lane, [])
  for (const n of g.nodes) byLane.get(laneOf(n.status))!.push(n)

  let x = 0
  let maxH = 0
  const laneRects: { lane: string; x: number; w: number }[] = []
  for (const lane of LANES) {
    const members = byLane.get(lane)!
    if (members.length === 0) continue
    members.sort((a, b) => {
      const ta = topo(a.id, new Set())
      const tb = topo(b.id, new Set())
      return ta - tb || (a.title < b.title ? -1 : 1)
    })
    let w = 220
    for (const m of members) w = Math.max(w, cardSizeOf(input.sizes, m).w)
    const laneW = w + 32
    let y = LABEL_H
    for (const m of members) {
      const size = cardSizeOf(input.sizes, m)
      nodes.set(m.id, {
        rel: { x: x + 16, y, w: size.w, h: size.h },
        abs: { x: x + 16, y, w: size.w, h: size.h },
        expanded: g.expanded.has(m.id),
      })
      y += size.h + ROW_GAP
    }
    laneRects.push({ lane, x, w: laneW })
    maxH = Math.max(maxH, y)
    x += laneW + LANE_GAP
  }
  for (const lr of laneRects) {
    zones.push({ label: lr.lane, rect: { x: lr.x, y: 0, w: lr.w, h: maxH + 8 } })
  }
  for (const p of nodes.values()) p.abs = p.rel

  return {
    nodes,
    routes: new Map<string, Pt[]>(),
    containment: g.containment,
    rootSize: { w: Math.max(0, x - LANE_GAP), h: maxH + 8 },
    edgeMode: 'overlay',
    zones,
  }
}
