// Layered (dagre) layout for the Workload execution DAG.
//
// Every container — the root canvas and each expanded box — lays out its
// direct children independently with dagre (rankdir TB, the mermaid TD
// look): dependencies sit above their dependents, edges flow downward.
// Children with no dep edges are not locked to a grid: they FLOAT — a
// skyline packer drops each one into the lowest free pocket (beside tall
// boxes, beside the ranked graph), so space fills organically instead of
// in fixed rows.
//
// Sizing is recursive bottom-up: the deepest open boxes are laid out first
// and their resulting dimensions (+ header / padding) become their node
// size in the parent's graph. The DOM renders every child absolutely
// positioned from this result; FLIP (core/flip.ts) animates the deltas.
//
// Framework-free and DOM-free — bun-testable. Card sizes arrive through a
// `sizes` map measured by the view (keys `card:<id>` for canvas cards,
// `hdr:<id>` for in-header cards); missing entries use a title-length
// estimate that the first ResizeObserver pass corrects.

import dagre from '@dagrejs/dagre'
import { renderableChildren, type DagIndex, type DagEdge, type DagNode } from './dag'

export interface Size {
  w: number
  h: number
}

export interface Pt {
  x: number
  y: number
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export interface PlacedNode {
  /** Position within the parent's children-container (padding baked in). */
  rel: Rect
  /** Position in root-row (canvas) coordinates. */
  abs: Rect
  expanded: boolean
  /** Height of the box header strip (0 for collapsed cards). */
  headerH: number
}

export interface DagLayout {
  nodes: Map<string, PlacedNode>
  /** dagre-routed intra-container edges in canvas coords, key `${up}->${down}`. */
  routes: Map<string, Pt[]>
  /** Size of the root container element. */
  rootSize: Size
}

// Spacing constants — keep consistent with the previous flex gaps (14/18px).
export const BOX_PAD = 14
export const GRID_GAP = 14
export const RANK_SEP = 44
export const NODE_SEP = 18
/** The float packer aims for a row-dominant aspect (cards are wide and short). */
const PACK_ASPECT = 5
/** Box header chrome: 8px top/bottom padding + 1px border-bottom. */
const HEADER_VPAD = 17
/** Header width beyond the card: 10px side paddings + 8px gap + 22px close + borders. */
const HEADER_EXTRA = 52

/** Pre-measurement estimate for a card; corrected by the first measure pass. */
export function estimateCardSize(title: string): Size {
  return { w: Math.min(300, Math.max(120, 96 + title.length * 6.4)), h: 35 }
}

export type SizeMap = ReadonlyMap<string, Size>

const cardSize = (sizes: SizeMap, n: DagNode): Size =>
  sizes.get(`card:${n.id}`) ?? estimateCardSize(n.title)

const headerCardSize = (sizes: SizeMap, n: DagNode): Size =>
  sizes.get(`hdr:${n.id}`) ?? estimateCardSize(n.title)

// ─── Container algorithms ───────────────────────────────────────────────────

interface Item {
  id: string
  size: Size
}

interface ContainerResult {
  /** Child positions relative to the container origin (no padding). */
  pos: Map<string, Rect>
  /** Edge polylines relative to the container origin, key `${up}->${down}`. */
  routes: Map<string, Pt[]>
  size: Size
}

/** Skyline segment: the heightfield over [x, x+w) sits at `y`. */
interface SkySeg {
  x: number
  w: number
  y: number
}

/**
 * Floating skyline packer for children with no internal dependency edges.
 * Nodes are not locked to grid rows — each one floats into the lowest free
 * pocket (ties go left), so cards nestle beside tall boxes and beside the
 * ranked graph instead of forming fixed bands. Taller items place first
 * (stable order otherwise) for tight, deterministic packing.
 *
 * `seed` (optional) pre-occupies a block at (0,0) — the container's dagre
 * graph — so loose nodes float around it. The width never exceeds `avail`
 * (the viewport keeps nodes on screen) unless a single child or the seed
 * is wider.
 */
export function packLayout(
  items: readonly Item[],
  gap: number = GRID_GAP,
  avail: number = Infinity,
  seed?: Size,
): ContainerResult {
  const pos = new Map<string, Rect>()
  if (items.length === 0) {
    return { pos, routes: new Map(), size: { w: seed?.w ?? 0, h: seed?.h ?? 0 } }
  }

  let maxW = seed?.w ?? 0
  let area = seed ? (seed.w + gap) * (seed.h + gap) : 0
  for (const it of items) {
    maxW = Math.max(maxW, it.size.w)
    area += (it.size.w + gap) * (it.size.h + gap)
  }
  const target = Math.max(maxW, Math.min(Math.ceil(Math.sqrt(area * PACK_ASPECT)), avail))

  // Heightfield over [0, target), pre-seeded with the dagre graph block.
  let sky: SkySeg[] =
    seed && seed.w > 0 && seed.h > 0
      ? seed.w + gap < target
        ? [
            { x: 0, w: seed.w + gap, y: seed.h + gap },
            { x: seed.w + gap, w: target - seed.w - gap, y: 0 },
          ]
        : [{ x: 0, w: target, y: seed.h + gap }]
      : [{ x: 0, w: target, y: 0 }]

  const heightOver = (x: number, w: number): number => {
    let y = 0
    for (const s of sky) {
      if (s.x + s.w <= x || s.x >= x + w) continue
      y = Math.max(y, s.y)
    }
    return y
  }

  const occupy = (x: number, w: number, y: number): void => {
    const next: SkySeg[] = []
    for (const s of sky) {
      if (s.x + s.w <= x || s.x >= x + w) {
        next.push(s)
        continue
      }
      if (s.x < x) next.push({ x: s.x, w: x - s.x, y: s.y })
      if (s.x + s.w > x + w) next.push({ x: x + w, w: s.x + s.w - (x + w), y: s.y })
    }
    next.push({ x, w, y })
    next.sort((a, b) => a.x - b.x)
    // Merge equal-height neighbors to keep the field small.
    sky = next.reduce<SkySeg[]>((acc, s) => {
      const last = acc[acc.length - 1]
      if (last && Math.abs(last.y - s.y) < 0.01 && Math.abs(last.x + last.w - s.x) < 0.01) {
        last.w += s.w
      } else {
        acc.push({ ...s })
      }
      return acc
    }, [])
  }

  // Taller first, stable within equal heights (cards keep their tree order).
  const order = items
    .map((it, i) => ({ it, i }))
    .sort((a, b) => b.it.size.h - a.it.size.h || a.i - b.i)

  let width = seed?.w ?? 0
  let height = seed?.h ?? 0
  for (const { it } of order) {
    // Candidate x positions: skyline segment starts (bottom-left rule).
    let best: { x: number; y: number } | null = null
    for (const s of sky) {
      const x = s.x
      if (x + it.size.w > target + 0.01) continue
      const y = heightOver(x, it.size.w)
      if (!best || y < best.y - 0.01 || (Math.abs(y - best.y) < 0.01 && x < best.x)) {
        best = { x, y }
      }
    }
    // Wider than the budget (single huge child): drop below everything.
    const x = best ? best.x : 0
    const y = best ? best.y : height + (height > 0 ? gap : 0)
    pos.set(it.id, { x, y, w: it.size.w, h: it.size.h })
    occupy(x, it.size.w + gap, y + it.size.h + gap)
    width = Math.max(width, x + it.size.w)
    height = Math.max(height, y + it.size.h)
  }
  return { pos, routes: new Map(), size: { w: width, h: height } }
}

/** Dagre layered layout for containers with internal dependency edges.
 *  `deps` are upstream→downstream pairs (arrow points at the dependent). */
export function dagreLayout(
  items: readonly Item[],
  deps: readonly { up: string; down: string }[],
): ContainerResult {
  const g = new dagre.graphlib.Graph()
  g.setGraph({ rankdir: 'TB', ranksep: RANK_SEP, nodesep: NODE_SEP, marginx: 0, marginy: 0 })
  g.setDefaultEdgeLabel(() => ({}))
  for (const it of items) g.setNode(it.id, { width: it.size.w, height: it.size.h })
  for (const d of deps) g.setEdge(d.up, d.down)
  dagre.layout(g)

  // Normalize: dagre coordinates are centers; shift everything so the
  // bounding box (nodes + edge points) starts at (0,0).
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const it of items) {
    const n = g.node(it.id)
    minX = Math.min(minX, n.x - n.width / 2)
    minY = Math.min(minY, n.y - n.height / 2)
    maxX = Math.max(maxX, n.x + n.width / 2)
    maxY = Math.max(maxY, n.y + n.height / 2)
  }
  const edgePts = new Map<string, Pt[]>()
  for (const d of deps) {
    const e = g.edge(d.up, d.down)
    if (!e?.points) continue
    for (const p of e.points) {
      minX = Math.min(minX, p.x)
      minY = Math.min(minY, p.y)
      maxX = Math.max(maxX, p.x)
      maxY = Math.max(maxY, p.y)
    }
    edgePts.set(`${d.up}->${d.down}`, e.points)
  }
  if (!Number.isFinite(minX)) {
    minX = 0
    minY = 0
    maxX = 0
    maxY = 0
  }

  const pos = new Map<string, Rect>()
  for (const it of items) {
    const n = g.node(it.id)
    pos.set(it.id, {
      x: n.x - n.width / 2 - minX,
      y: n.y - n.height / 2 - minY,
      w: it.size.w,
      h: it.size.h,
    })
  }
  const routes = new Map<string, Pt[]>()
  for (const [key, pts] of edgePts) {
    routes.set(
      key,
      pts.map((p) => ({ x: p.x - minX, y: p.y - minY })),
    )
  }
  return { pos, routes, size: { w: maxX - minX, h: maxY - minY } }
}

// ─── The full recursive layout ──────────────────────────────────────────────

export function computeLayout(
  index: DagIndex,
  open: ReadonlySet<string>,
  showArchived: boolean,
  edges: readonly DagEdge[],
  sizes: SizeMap,
  /** Viewport content width — floated packs wrap inside it so nodes stay
   *  on screen. (Ranked dagre graphs keep their natural width; only
   *  genuinely wide dependency graphs ever scroll.) */
  maxWidth: number = Infinity,
): DagLayout {
  const nodes = new Map<string, PlacedNode>()
  const routes = new Map<string, Pt[]>()

  // depends_on pairs as upstream→downstream (from depends_on to ⇒ to is up).
  const deps: { up: string; down: string }[] = []
  const depSeen = new Set<string>()
  for (const e of edges) {
    if (e.kind !== 'depends_on' || e.fromId === e.toId) continue
    const key = `${e.toId}->${e.fromId}`
    if (depSeen.has(key)) continue
    depSeen.add(key)
    deps.push({ up: e.toId, down: e.fromId })
  }

  /** Edge routes per container, relative to its content origin. */
  const containerRoutes = new Map<string, Map<string, Pt[]>>()

  /** Bottom-up: lay out a container's children; returns the content size
   *  INCLUDING `pad` on all sides (child rel positions have pad baked in).
   *  `avail` is the width budget the container should try to stay inside. */
  const layoutContainer = (cid: string, pad: number, avail: number): Size => {
    const kids = renderableChildren(index, cid, showArchived)
    const innerAvail = Math.max(280, avail - 2 * pad)
    const items: Item[] = []
    const meta = new Map<string, { expanded: boolean; headerH: number }>()
    for (const k of kids) {
      const expandable = renderableChildren(index, k.id, showArchived).length > 0
      if (open.has(k.id) && expandable) {
        const content = layoutContainer(k.id, BOX_PAD, innerAvail)
        const hc = headerCardSize(sizes, k)
        const headerH = hc.h + HEADER_VPAD
        items.push({
          id: k.id,
          size: {
            w: Math.max(content.w, hc.w + HEADER_EXTRA),
            h: headerH + content.h,
          },
        })
        meta.set(k.id, { expanded: true, headerH })
      } else {
        items.push({ id: k.id, size: cardSize(sizes, k) })
        meta.set(k.id, { expanded: false, headerH: 0 })
      }
    }

    const idSet = new Set(kids.map((k) => k.id))
    const local = deps.filter((d) => idSet.has(d.up) && idSet.has(d.down))

    // Dep-edged children get dagre ranks; the unconnected rest FLOAT around
    // the graph block via the skyline packer (instead of an endless rank-0
    // row or a fixed band). No edges at all => everything floats.
    let result: ContainerResult
    if (local.length === 0) {
      result = packLayout(items, GRID_GAP, innerAvail)
    } else {
      const inGraph = new Set(local.flatMap((d) => [d.up, d.down]))
      const connected = items.filter((i) => inGraph.has(i.id))
      const loose = items.filter((i) => !inGraph.has(i.id))
      const graph = dagreLayout(connected, local)
      if (loose.length === 0) {
        result = graph
      } else {
        const packed = packLayout(loose, GRID_GAP, innerAvail, graph.size)
        for (const [id, r] of graph.pos) packed.pos.set(id, r)
        result = { pos: packed.pos, routes: graph.routes, size: packed.size }
      }
    }

    for (const [id, r] of result.pos) {
      const m = meta.get(id)!
      nodes.set(id, {
        rel: { x: r.x + pad, y: r.y + pad, w: r.w, h: r.h },
        abs: { x: 0, y: 0, w: r.w, h: r.h }, // filled by the top-down pass
        expanded: m.expanded,
        headerH: m.headerH,
      })
    }
    const padded = new Map<string, Pt[]>()
    for (const [key, pts] of result.routes) {
      padded.set(
        key,
        pts.map((p) => ({ x: p.x + pad, y: p.y + pad })),
      )
    }
    containerRoutes.set(cid, padded)
    return { w: result.size.w + 2 * pad, h: result.size.h + 2 * pad }
  }

  const rootSize = layoutContainer(index.rootId, 0, maxWidth)

  // Top-down pass: accumulate content origins into canvas-absolute coords.
  const finalize = (cid: string, ox: number, oy: number): void => {
    for (const k of renderableChildren(index, cid, showArchived)) {
      const p = nodes.get(k.id)
      if (!p) continue
      p.abs = { x: ox + p.rel.x, y: oy + p.rel.y, w: p.rel.w, h: p.rel.h }
      if (p.expanded) {
        // Children-container sits below the header inside the box.
        finalize(k.id, p.abs.x, p.abs.y + p.headerH)
      }
    }
    const local = containerRoutes.get(cid)
    if (local) {
      for (const [key, pts] of local) {
        routes.set(
          key,
          pts.map((p) => ({ x: p.x + ox, y: p.y + oy })),
        )
      }
    }
  }
  finalize(index.rootId, 0, 0)

  return { nodes, routes, rootSize }
}

export const EMPTY_LAYOUT: DagLayout = {
  nodes: new Map(),
  routes: new Map(),
  rootSize: { w: 0, h: 0 },
}
