// DAG-LAB/treemap — mass of work.
// trak plan: 2d3f3ed2-78ab-4b14-ae24-cb353f9a57ea
//
// UX thesis: area = amount of work. A squarified treemap where a collapsed
// node's tile area is its FULL hidden subtree size — big unexplored epics
// look big. Expanding a node turns its tile into a region: a slim parent
// strip on top, children tiling the space beneath.

import {
  buildVisibleGraph,
  normalize,
  type DagLayout,
  type PlacedNode,
  type Rect,
  type Pt,
  type VisibleGraph,
} from '../layout'
import type { LayoutInput } from './types'

const STRIP_H = 32
const INSET = 5

interface Weighted {
  id: string
  weight: number
}

/** Squarified treemap (Bruls et al., simplified) into `rect`. */
function squarify(items: Weighted[], rect: Rect, out: Map<string, Rect>): void {
  const total = items.reduce((a, b) => a + b.weight, 0)
  if (total <= 0 || items.length === 0) return
  let r = { ...rect }
  let row: Weighted[] = []
  let rest = [...items].sort((a, b) => b.weight - a.weight)
  const scale = (r.w * r.h) / total

  const worst = (rowItems: Weighted[], side: number): number => {
    const area = rowItems.reduce((a, b) => a + b.weight * scale, 0)
    if (area === 0) return Infinity
    const thick = area / side
    let m = 0
    for (const it of rowItems) {
      const len = (it.weight * scale) / thick
      m = Math.max(m, Math.max(thick / len, len / thick))
    }
    return m
  }

  const layoutRow = (rowItems: Weighted[]): void => {
    const horizontal = r.w >= r.h // row laid along the shorter side
    const side = horizontal ? r.h : r.w
    const area = rowItems.reduce((a, b) => a + b.weight * scale, 0)
    const thick = side > 0 ? area / side : 0
    let off = 0
    for (const it of rowItems) {
      const len = thick > 0 ? (it.weight * scale) / thick : 0
      out.set(
        it.id,
        horizontal
          ? { x: r.x, y: r.y + off, w: thick, h: len }
          : { x: r.x + off, y: r.y, w: len, h: thick },
      )
      off += len
    }
    r = horizontal
      ? { x: r.x + thick, y: r.y, w: r.w - thick, h: r.h }
      : { x: r.x, y: r.y + thick, w: r.w, h: r.h - thick }
  }

  while (rest.length > 0) {
    const side = Math.min(r.w, r.h)
    const next = rest[0]!
    if (row.length === 0 || worst([...row, next], side) <= worst(row, side)) {
      row.push(next)
      rest = rest.slice(1)
    } else {
      layoutRow(row)
      row = []
    }
  }
  if (row.length > 0) layoutRow(row)
}

export function computeTreemap(input: LayoutInput): DagLayout {
  const g = buildVisibleGraph(input.index, input.open, input.showArchived, input.edges)
  const nodes = new Map<string, PlacedNode>()

  const weight = (gr: VisibleGraph, id: string): number => {
    if (!gr.expanded.has(id)) return Math.max(1, gr.subtreeSize(id))
    let total = 2 // the parent strip earns some area itself
    for (const c of gr.childrenOf(id)) total += weight(gr, c.id)
    return total
  }

  const W = Math.max(640, input.viewportW)
  const H = Math.max(480, Math.round(input.viewportH * 0.92))

  const placeRegion = (id: string, rect: Rect): void => {
    if (!g.expanded.has(id)) {
      nodes.set(id, {
        rel: rect,
        abs: rect,
        expanded: false,
        fill: true,
      })
      return
    }
    // Parent strip + children region.
    const strip: Rect = { x: rect.x, y: rect.y, w: rect.w, h: Math.min(STRIP_H, rect.h) }
    nodes.set(id, { rel: strip, abs: strip, expanded: true, fill: true })
    const inner: Rect = {
      x: rect.x + INSET,
      y: rect.y + strip.h + INSET,
      w: Math.max(10, rect.w - 2 * INSET),
      h: Math.max(10, rect.h - strip.h - 2 * INSET),
    }
    const kids = g.childrenOf(id)
    const rects = new Map<string, Rect>()
    squarify(
      kids.map((k) => ({ id: k.id, weight: weight(g, k.id) })),
      inner,
      rects,
    )
    for (const k of kids) {
      const kr = rects.get(k.id)
      if (!kr) continue
      const padded: Rect = {
        x: kr.x + 2,
        y: kr.y + 2,
        w: Math.max(8, kr.w - 4),
        h: Math.max(8, kr.h - 4),
      }
      placeRegion(k.id, padded)
    }
  }

  const tops = g.nodes.filter((n) => g.depth.get(n.id) === 0)
  const rects = new Map<string, Rect>()
  squarify(
    tops.map((t) => ({ id: t.id, weight: weight(g, t.id) })),
    { x: 0, y: 0, w: W, h: H },
    rects,
  )
  for (const t of tops) {
    const r = rects.get(t.id)
    if (!r) continue
    placeRegion(t.id, { x: r.x + 3, y: r.y + 3, w: Math.max(8, r.w - 6), h: Math.max(8, r.h - 6) })
  }

  const rootSize = normalize(nodes, undefined, 0)
  return {
    nodes,
    routes: new Map<string, Pt[]>(),
    containment: [], // containment is the nesting itself
    rootSize,
    edgeMode: 'overlay',
  }
}
