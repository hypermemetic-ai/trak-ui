// DAG-LAB/radial — orbital hierarchy.
// trak plan: 998d7433-9490-4a33-addf-c8b26cb50474
//
// UX thesis: depth-at-a-glance. The Workload is a star system — top-level
// epics orbit on ring 1, their children on ring 2, recursively. Angular
// sectors are allocated by visible-subtree weight and children subdivide
// the parent's sector, so lineage reads as a wedge.

import {
  buildVisibleGraph,
  cardSizeOf,
  normalize,
  type DagLayout,
  type PlacedNode,
  type Pt,
} from '../layout'
import type { LayoutInput } from './types'

const RING_BASE = 200
const RING_GAP = 190

export function computeRadial(input: LayoutInput): DagLayout {
  const g = buildVisibleGraph(input.index, input.open, input.showArchived, input.edges)
  const nodes = new Map<string, PlacedNode>()
  const routes = new Map<string, Pt[]>()
  const center: Map<string, Pt> = new Map()

  // Weight = number of visible leaves under the node (min 1).
  const weight = (id: string): number => {
    if (!g.expanded.has(id)) return 1
    let total = 0
    for (const c of g.childrenOf(id)) total += weight(c.id)
    return Math.max(1, total)
  }

  // Recursive sector assignment: [a0, a1) per node, children subdivide.
  const place = (id: string, a0: number, a1: number, depth: number): void => {
    const n = g.byId.get(id)!
    const size = cardSizeOf(input.sizes, n)
    const r = RING_BASE + depth * RING_GAP
    const mid = (a0 + a1) / 2
    const cx = Math.cos(mid) * r
    const cy = Math.sin(mid) * r
    center.set(id, { x: cx, y: cy })
    nodes.set(id, {
      rel: { x: cx - size.w / 2, y: cy - size.h / 2, w: size.w, h: size.h },
      abs: { x: 0, y: 0, w: size.w, h: size.h },
      expanded: g.expanded.has(id),
    })
    if (g.expanded.has(id)) {
      const kids = g.childrenOf(id)
      const total = kids.reduce((acc, k) => acc + weight(k.id), 0) || 1
      let a = a0
      for (const k of kids) {
        const sweep = ((a1 - a0) * weight(k.id)) / total
        place(k.id, a, a + sweep, depth + 1)
        a += sweep
      }
    }
  }

  const tops = input.index ? g.nodes.filter((n) => g.depth.get(n.id) === 0) : []
  const total = tops.reduce((acc, t) => acc + weight(t.id), 0) || 1
  let a = -Math.PI / 2
  for (const t of tops) {
    const sweep = (2 * Math.PI * weight(t.id)) / total
    place(t.id, a, a + sweep, 0)
    a += sweep
  }

  // Per-ring angular relaxation so same-ring cards don't collide: sweep
  // sorted-by-angle neighbors apart (two passes), then re-derive centers.
  const rings = new Map<number, string[]>()
  for (const n of g.nodes) {
    const d = g.depth.get(n.id)!
    let arr = rings.get(d)
    if (!arr) rings.set(d, (arr = []))
    arr.push(n.id)
  }
  for (const [d, ids] of rings) {
    let r = RING_BASE + d * RING_GAP
    // If the ring can't fit everyone at this radius, grow the orbit until
    // the total required arc fits inside 2π.
    const needTotal = ids.reduce((acc, id) => acc + nodes.get(id)!.rel.w + 24, 0)
    if (needTotal > 2 * Math.PI * r) r = needTotal / (2 * Math.PI)
    const ang = new Map(ids.map((id) => [id, Math.atan2(center.get(id)!.y, center.get(id)!.x)]))
    const sorted = [...ids].sort((x, y) => ang.get(x)! - ang.get(y)!)
    const need = (i: number): number => {
      const aW = nodes.get(sorted[i]!)!.rel.w
      const bW = nodes.get(sorted[(i + 1) % sorted.length]!)!.rel.w
      return (aW / 2 + bW / 2 + 24) / r
    }
    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < sorted.length - 1; i++) {
        const aId = sorted[i]!
        const bId = sorted[i + 1]!
        const gap = ang.get(bId)! - ang.get(aId)!
        const min = need(i)
        if (gap < min) ang.set(bId, ang.get(aId)! + min)
      }
    }
    for (const id of sorted) {
      const th = ang.get(id)!
      const p = nodes.get(id)!
      const cx = Math.cos(th) * r
      const cy = Math.sin(th) * r
      center.set(id, { x: cx, y: cy })
      p.rel = { ...p.rel, x: cx - p.rel.w / 2, y: cy - p.rel.h / 2 }
    }
  }

  // Containment spokes parent → child.
  for (const { p, c } of g.containment) {
    const a0 = center.get(p)
    const b0 = center.get(c)
    if (a0 && b0) routes.set(`contain:${p}->${c}`, [a0, b0])
  }

  const rootSize = normalize(nodes, routes, 24)
  return { nodes, routes, containment: g.containment, rootSize, edgeMode: 'overlay' }
}
