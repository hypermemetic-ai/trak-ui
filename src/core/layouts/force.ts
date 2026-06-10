// DAG-LAB/force — organic clusters.
// trak plan: f4735dec-556f-4cf1-bfeb-a4d10109b33c
//
// UX thesis: let the graph find its own shape. A DETERMINISTIC
// force-directed layout (precomputed at layout time, no runtime physics):
// deps + containment are springs, everything repels, clusters emerge —
// related work literally gravitates together.

import {
  buildVisibleGraph,
  cardSizeOf,
  normalize,
  type DagLayout,
  type PlacedNode,
  type Pt,
} from '../layout'
import type { LayoutInput } from './types'

const ITERATIONS = 160
const SPRING_REST = 200
const SPRING_K = 0.04
const REPULSE = 320000
const CENTER_K = 0.012
const DEOVERLAP_PASSES = 40

export function computeForce(input: LayoutInput): DagLayout {
  const g = buildVisibleGraph(input.index, input.open, input.showArchived, input.edges)
  const ids = g.nodes.map((n) => n.id)
  const size = new Map(ids.map((id) => [id, cardSizeOf(input.sizes, g.byId.get(id)!)]))

  // Deterministic phyllotaxis seed — stable across runs for identical input.
  const pos = new Map<string, Pt>()
  ids.forEach((id, i) => {
    const r = 60 * Math.sqrt(i + 1)
    const th = (i + 1) * 2.399963
    pos.set(id, { x: r * Math.cos(th), y: r * Math.sin(th) })
  })

  const springs: { a: string; b: string }[] = [
    ...g.deps.map((d) => ({ a: d.up, b: d.down })),
    ...g.containment.map((c) => ({ a: c.p, b: c.c })),
  ]

  for (let it = 0; it < ITERATIONS; it++) {
    const force = new Map<string, Pt>(ids.map((id) => [id, { x: 0, y: 0 }]))
    // Pairwise repulsion (capped).
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = pos.get(ids[i]!)!
        const b = pos.get(ids[j]!)!
        let dx = a.x - b.x
        let dy = a.y - b.y
        const d2 = Math.max(400, dx * dx + dy * dy)
        const d = Math.sqrt(d2)
        const f = Math.min(60, REPULSE / d2)
        dx /= d
        dy /= d
        const fa = force.get(ids[i]!)!
        const fb = force.get(ids[j]!)!
        fa.x += dx * f
        fa.y += dy * f
        fb.x -= dx * f
        fb.y -= dy * f
      }
    }
    // Springs.
    for (const s of springs) {
      const a = pos.get(s.a)!
      const b = pos.get(s.b)!
      const dx = b.x - a.x
      const dy = b.y - a.y
      const d = Math.max(1, Math.hypot(dx, dy))
      const f = (d - SPRING_REST) * SPRING_K
      const fa = force.get(s.a)!
      const fb = force.get(s.b)!
      fa.x += (dx / d) * f
      fa.y += (dy / d) * f
      fb.x -= (dx / d) * f
      fb.y -= (dy / d) * f
    }
    // Weak centering + integrate with cooling.
    const cool = 1 - it / ITERATIONS
    for (const id of ids) {
      const p = pos.get(id)!
      const f = force.get(id)!
      f.x -= p.x * CENTER_K
      f.y -= p.y * CENTER_K
      const mag = Math.hypot(f.x, f.y)
      const cap = 24 * cool + 2
      const s = mag > cap ? cap / mag : 1
      p.x += f.x * s
      p.y += f.y * s
    }
  }

  // Rectangle de-overlap sweeps (cards are wide — separate along the axis
  // with the smallest push).
  for (let pass = 0; pass < DEOVERLAP_PASSES; pass++) {
    let moved = false
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = pos.get(ids[i]!)!
        const b = pos.get(ids[j]!)!
        const sa = size.get(ids[i]!)!
        const sb = size.get(ids[j]!)!
        const ox = (sa.w + sb.w) / 2 + 14 - Math.abs(a.x - b.x)
        const oy = (sa.h + sb.h) / 2 + 14 - Math.abs(a.y - b.y)
        if (ox <= 0 || oy <= 0) continue
        moved = true
        if (ox < oy) {
          const push = (ox / 2 + 0.5) * (a.x < b.x ? -1 : 1)
          a.x += push
          b.x -= push
        } else {
          const push = (oy / 2 + 0.5) * (a.y < b.y ? -1 : 1)
          a.y += push
          b.y -= push
        }
      }
    }
    if (!moved) break
  }

  const nodes = new Map<string, PlacedNode>()
  for (const id of ids) {
    const p = pos.get(id)!
    const s = size.get(id)!
    const rect = { x: p.x - s.w / 2, y: p.y - s.h / 2, w: s.w, h: s.h }
    nodes.set(id, { rel: rect, abs: rect, expanded: g.expanded.has(id) })
  }
  const rootSize = normalize(nodes, undefined, 24)
  return {
    nodes,
    routes: new Map<string, Pt[]>(),
    containment: g.containment,
    rootSize,
    edgeMode: 'overlay',
  }
}
