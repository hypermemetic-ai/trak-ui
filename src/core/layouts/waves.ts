// DAG-LAB/waves — execution waves.
// trak plan: 599289c1-9e49-476a-9591-05d8d0e6a293
//
// UX thesis: "what can start RIGHT NOW?" Wave 0 holds every visible node
// with no unfinished upstream; wave N is blocked N levels deep. The top
// band is the actionable frontier — triage reads top to bottom.

import {
  buildVisibleGraph,
  cardSizeOf,
  type DagLayout,
  type PlacedNode,
  type LayoutZone,
  type Pt,
} from '../layout'
import type { LayoutInput } from './types'

const BAND_PAD = 40
const GAP = 12

export function computeWaves(input: LayoutInput): DagLayout {
  const g = buildVisibleGraph(input.index, input.open, input.showArchived, input.edges)
  const nodes = new Map<string, PlacedNode>()
  const zones: LayoutZone[] = []

  // Blocking upstreams only — a done dependency doesn't hold you back.
  const blockingUps = new Map<string, string[]>()
  for (const d of g.deps) {
    const up = g.byId.get(d.up)
    if (!up || up.status.toLowerCase() === 'done') continue
    let arr = blockingUps.get(d.down)
    if (!arr) blockingUps.set(d.down, (arr = []))
    arr.push(d.up)
  }
  const memo = new Map<string, number>()
  const wave = (id: string, seen: Set<string>): number => {
    const hit = memo.get(id)
    if (hit !== undefined) return hit
    if (seen.has(id)) return 0
    seen.add(id)
    let w = 0
    for (const u of blockingUps.get(id) ?? []) w = Math.max(w, wave(u, seen) + 1)
    memo.set(id, w)
    return w
  }

  const byWave = new Map<number, typeof g.nodes>()
  for (const n of g.nodes) {
    const w = wave(n.id, new Set())
    let arr = byWave.get(w)
    if (!arr) byWave.set(w, (arr = []))
    arr.push(n)
  }

  const budget = Math.max(480, input.viewportW)
  let y = 0
  let width = 0
  for (const w of [...byWave.keys()].sort((a, b) => a - b)) {
    const members = byWave.get(w)!
    members.sort((a, b) => (a.title < b.title ? -1 : 1))
    const bandTop = y
    let x = 16
    let rowH = 0
    y += BAND_PAD
    for (const m of members) {
      const size = cardSizeOf(input.sizes, m)
      if (x > 16 && x + size.w > budget - 16) {
        x = 16
        y += rowH + GAP
        rowH = 0
      }
      nodes.set(m.id, {
        rel: { x, y, w: size.w, h: size.h },
        abs: { x, y, w: size.w, h: size.h },
        expanded: g.expanded.has(m.id),
      })
      rowH = Math.max(rowH, size.h)
      width = Math.max(width, x + size.w + 16)
      x += size.w + GAP
    }
    y += rowH + 18
    zones.push({
      label: w === 0 ? 'wave 0 — unblocked, start now' : `wave ${w} — blocked ${w} deep`,
      rect: { x: 0, y: bandTop, w: 0, h: y - bandTop - 8 }, // width patched below
    })
  }
  for (const z of zones) z.rect.w = width
  for (const p of nodes.values()) p.abs = p.rel

  return {
    nodes,
    routes: new Map<string, Pt[]>(),
    containment: g.containment,
    rootSize: { w: width, h: y },
    edgeMode: 'overlay',
    zones,
  }
}
