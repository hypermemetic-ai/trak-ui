// Flat layered layout for the Workload execution DAG — one global dagre
// graph, the traditional mermaid TD look.
//
// Expanding a facet DISSOLVES its boundary: its children join the global
// graph as ordinary nodes, linked to the parent card by subtle containment
// edges (parent above, children below). depends_on edges between ANY two
// visible nodes — formerly awkward cross-box overlays — are first-class
// dagre edges, so the layout engine ranks and routes them itself instead
// of arrows being drawn over the diagram. Collapsing folds the subtree
// back into the parent card.
//
// Structure:
//   * union-find over (dep ∪ containment ∪ chain) edges splits the visible
//     set into connected components; each component gets its own dagre
//     layout (rankdir TB).
//   * loose children of an expanded parent (no dep edges at all) are
//     stitched into a compact grid with INVISIBLE chain edges so they
//     don't explode into one endless rank row.
//   * component blocks and unconnected singles then FLOAT via the skyline
//     packer inside the viewport width.
//
// Framework-free and DOM-free — bun-testable. Card sizes arrive through a
// `sizes` map measured by the view (key `card:<id>`); missing entries use
// a title-length estimate that the first ResizeObserver pass corrects.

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
  /** Position within the root container (the canvas is flat now). */
  rel: Rect
  /** Same as rel — kept distinct for the edge layer / tests. */
  abs: Rect
  /** The node is expanded: its children are dissolved into the graph. */
  expanded: boolean
  /** Card stretches to the rect (treemap/icicle tiles) instead of
   *  shrink-wrapping its content. */
  fill?: boolean
}

/** A labeled background region (swimlane, wave band, epic column). */
export interface LayoutZone {
  label: string
  rect: Rect
}

export interface ContainmentPair {
  /** The expanded parent card. */
  p: string
  /** A visible direct child. */
  c: string
}

export interface DagLayout {
  nodes: Map<string, PlacedNode>
  /** Edge routes in canvas coords. Keys: `${up}->${down}` for depends_on,
   *  `contain:${p}->${c}` for containment. */
  routes: Map<string, Pt[]>
  /** Parent→child pairs to render as containment edges. */
  containment: ContainmentPair[]
  /** Size of the root container element. */
  rootSize: Size
  /** 'strict' (default): dagre routes validated against cards, Manhattan
   *  fallback. 'overlay': routes render as given; dep edges without a
   *  route get a plain bezier — for layouts where cards tile the plane. */
  edgeMode?: 'strict' | 'overlay'
  /** Labeled background regions rendered behind the cards. */
  zones?: LayoutZone[]
}

// Spacing constants.
export const GRID_GAP = 14
export const RANK_SEP = 40
export const NODE_SEP = 16
/** The float packer's aspect bias. TE-16 ("I prefer deep dags instead of
 *  long ones"): biased TALL — the target width is ~sqrt(1.4·area), roughly
 *  half the old row-dominant budget, so packs grow DOWN into vertical
 *  scroll instead of sideways. A genuinely wide single component still
 *  wins (target ≥ the widest block). */
const PACK_ASPECT = 1.4

/** Pre-measurement estimate for a card; corrected by the first measure pass. */
export function estimateCardSize(title: string): Size {
  return { w: Math.min(300, Math.max(120, 96 + title.length * 6.4)), h: 35 }
}

export type SizeMap = ReadonlyMap<string, Size>

const cardSize = (sizes: SizeMap, n: DagNode): Size =>
  sizes.get(`card:${n.id}`) ?? estimateCardSize(n.title)

// ─── Skyline packer (components + singles float into free pockets) ─────────

interface Item {
  id: string
  size: Size
}

interface PackResult {
  pos: Map<string, Rect>
  size: Size
}

/** Skyline segment: the heightfield over [x, x+w) sits at `y`. */
interface SkySeg {
  x: number
  w: number
  y: number
}

/**
 * Floating skyline packer. Each block floats into the lowest free pocket
 * (ties go left); taller blocks place first (stable order otherwise) so
 * smaller pieces nestle beside graph components. Width never exceeds
 * `avail` (the viewport keeps nodes on screen) unless a single block is
 * wider.
 */
export function packLayout(
  items: readonly Item[],
  gap: number = GRID_GAP,
  avail: number = Infinity,
): PackResult {
  const pos = new Map<string, Rect>()
  if (items.length === 0) return { pos, size: { w: 0, h: 0 } }

  let maxW = 0
  let area = 0
  for (const it of items) {
    maxW = Math.max(maxW, it.size.w)
    area += (it.size.w + gap) * (it.size.h + gap)
  }
  const target = Math.max(maxW, Math.min(Math.ceil(Math.sqrt(area * PACK_ASPECT)), avail))

  let sky: SkySeg[] = [{ x: 0, w: target, y: 0 }]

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

  // Taller first, stable within equal heights.
  const order = items
    .map((it, i) => ({ it, i }))
    .sort((a, b) => b.it.size.h - a.it.size.h || a.i - b.i)

  let width = 0
  let height = 0
  for (const { it } of order) {
    let best: { x: number; y: number } | null = null
    for (const s of sky) {
      const x = s.x
      if (x + it.size.w > target + 0.01) continue
      const y = heightOver(x, it.size.w)
      if (!best || y < best.y - 0.01 || (Math.abs(y - best.y) < 0.01 && x < best.x)) {
        best = { x, y }
      }
    }
    const x = best ? best.x : 0
    const y = best ? best.y : height + (height > 0 ? gap : 0)
    pos.set(it.id, { x, y, w: it.size.w, h: it.size.h })
    occupy(x, it.size.w + gap, y + it.size.h + gap)
    width = Math.max(width, x + it.size.w)
    height = Math.max(height, y + it.size.h)
  }
  return { pos, size: { w: width, h: height } }
}

// ─── Per-component dagre ────────────────────────────────────────────────────

/** A graph edge with a render key (null = invisible structural edge). */
export interface GEdge {
  v: string
  w: string
  key: string | null
  weight: number
}

interface ComponentResult {
  pos: Map<string, Rect>
  routes: Map<string, Pt[]>
  size: Size
}

/** Dagre layered layout for one connected component. */
export function dagreLayout(
  items: readonly Item[],
  edges: readonly GEdge[],
  rankdir: 'TB' | 'LR' = 'TB',
): ComponentResult {
  const g = new dagre.graphlib.Graph()
  g.setGraph({
    rankdir,
    ranksep: rankdir === 'LR' ? RANK_SEP + 24 : RANK_SEP,
    nodesep: NODE_SEP,
    marginx: 0,
    marginy: 0,
  })
  g.setDefaultEdgeLabel(() => ({}))
  for (const it of items) g.setNode(it.id, { width: it.size.w, height: it.size.h })

  // One edge per (v,w) pair: later entries win (callers order chains <
  // containment < deps so dependency styling/routes take precedence).
  const byPair = new Map<string, GEdge>()
  for (const e of edges) {
    if (e.v === e.w) continue
    byPair.set(`${e.v}|${e.w}`, e)
  }
  for (const e of byPair.values()) g.setEdge(e.v, e.w, { weight: e.weight })
  dagre.layout(g)

  // Normalize: dagre coordinates are centers; shift so the bounding box
  // (nodes + edge points) starts at (0,0).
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
  for (const e of byPair.values()) {
    if (!e.key) continue
    const ge = g.edge(e.v, e.w)
    if (!ge?.points) continue
    for (const p of ge.points) {
      minX = Math.min(minX, p.x)
      minY = Math.min(minY, p.y)
      maxX = Math.max(maxX, p.x)
      maxY = Math.max(maxY, p.y)
    }
    edgePts.set(e.key, ge.points)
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

// ─── Shared visible-graph builder (used by every layout engine) ────────────

export interface VisibleGraph {
  /** Visible nodes in tree pre-order. */
  nodes: DagNode[]
  byId: Map<string, DagNode>
  /** Ids whose children are dissolved into the graph. */
  expanded: Set<string>
  /** Visible direct children of a visible (or root) id, render-filtered. */
  childrenOf: (id: string) => DagNode[]
  /** depends_on pairs among visible nodes, deduped, upstream→downstream. */
  deps: { up: string; down: string }[]
  /** Expanded parent → visible child pairs. */
  containment: ContainmentPair[]
  /** Visible-tree depth (top-level = 0). */
  depth: Map<string, number>
  /** Total subtree size in the FULL index (visible or not), incl. self. */
  subtreeSize: (id: string) => number
}

export function buildVisibleGraph(
  index: DagIndex,
  open: ReadonlySet<string>,
  showArchived: boolean,
  edges: readonly DagEdge[],
): VisibleGraph {
  const nodes: DagNode[] = []
  const expanded = new Set<string>()
  const depth = new Map<string, number>()
  const walk = (pid: string, d: number): void => {
    for (const c of renderableChildren(index, pid, showArchived)) {
      nodes.push(c)
      depth.set(c.id, d)
      if (open.has(c.id) && renderableChildren(index, c.id, showArchived).length > 0) {
        expanded.add(c.id)
        walk(c.id, d + 1)
      }
    }
  }
  walk(index.rootId, 0)
  const vis = new Set(nodes.map((n) => n.id))

  const deps: { up: string; down: string }[] = []
  const seen = new Set<string>()
  for (const e of edges) {
    if (e.kind !== 'depends_on' || e.fromId === e.toId) continue
    if (!vis.has(e.fromId) || !vis.has(e.toId)) continue
    const key = `${e.toId}->${e.fromId}`
    if (seen.has(key)) continue
    seen.add(key)
    deps.push({ up: e.toId, down: e.fromId })
  }

  const containment: ContainmentPair[] = []
  for (const p of expanded) {
    for (const c of renderableChildren(index, p, showArchived)) {
      containment.push({ p, c: c.id })
    }
  }

  const sizeMemo = new Map<string, number>()
  const subtreeSize = (id: string): number => {
    const hit = sizeMemo.get(id)
    if (hit !== undefined) return hit
    let total = 1
    for (const c of index.childrenOf.get(id) ?? []) total += subtreeSize(c.id)
    sizeMemo.set(id, total)
    return total
  }

  return {
    nodes,
    byId: new Map(nodes.map((n) => [n.id, n])),
    expanded,
    childrenOf: (id: string) =>
      renderableChildren(index, id, showArchived).filter(
        (c) => vis.has(c.id) || id === index.rootId,
      ),
    deps,
    containment,
    depth,
    subtreeSize,
  }
}

/** Public card-size lookup for layout engines. */
export function cardSizeOf(sizes: SizeMap, n: DagNode): Size {
  return cardSize(sizes, n)
}

/** Normalize node rects to a (0,0) origin and compute the canvas size. */
export function normalize(
  nodes: Map<string, PlacedNode>,
  routes?: Map<string, Pt[]>,
  pad = 0,
): Size {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of nodes.values()) {
    minX = Math.min(minX, p.rel.x)
    minY = Math.min(minY, p.rel.y)
    maxX = Math.max(maxX, p.rel.x + p.rel.w)
    maxY = Math.max(maxY, p.rel.y + p.rel.h)
  }
  if (routes) {
    for (const pts of routes.values()) {
      for (const q of pts) {
        minX = Math.min(minX, q.x)
        minY = Math.min(minY, q.y)
        maxX = Math.max(maxX, q.x)
        maxY = Math.max(maxY, q.y)
      }
    }
  }
  if (!Number.isFinite(minX)) return { w: 0, h: 0 }
  const dx = pad - minX
  const dy = pad - minY
  for (const p of nodes.values()) {
    p.rel = { ...p.rel, x: p.rel.x + dx, y: p.rel.y + dy }
    p.abs = p.rel
  }
  if (routes) {
    for (const [k, pts] of routes) {
      routes.set(k, pts.map((q) => ({ x: q.x + dx, y: q.y + dy })))
    }
  }
  return { w: maxX - minX + 2 * pad, h: maxY - minY + 2 * pad }
}

// ─── The full flat layout ───────────────────────────────────────────────────

/** Union-find with path compression. */
function findRoot(parent: Map<string, string>, id: string): string {
  let r = id
  while (parent.get(r) !== r) r = parent.get(r)!
  let cur = id
  while (parent.get(cur) !== r) {
    const next = parent.get(cur)!
    parent.set(cur, r)
    cur = next
  }
  return r
}

export function computeLayout(
  index: DagIndex,
  open: ReadonlySet<string>,
  showArchived: boolean,
  edges: readonly DagEdge[],
  sizes: SizeMap,
  /** Viewport content width — the pack wraps inside it so nodes stay on
   *  screen. (A genuinely wide dependency component still scrolls.) */
  maxWidth: number = Infinity,
  /** TB = mermaid TD (default); LR = the metro/pipeline reading. */
  rankdir: 'TB' | 'LR' = 'TB',
): DagLayout {
  // ── Visible set (same walk the store uses) ────────────────────────────
  const visible: DagNode[] = []
  const expanded = new Set<string>()
  const walk = (pid: string): void => {
    for (const c of renderableChildren(index, pid, showArchived)) {
      visible.push(c)
      if (open.has(c.id) && renderableChildren(index, c.id, showArchived).length > 0) {
        expanded.add(c.id)
        walk(c.id)
      }
    }
  }
  walk(index.rootId)
  const vis = new Set(visible.map((n) => n.id))

  // ── Edge sets ─────────────────────────────────────────────────────────
  // depends_on among visible nodes, deduped, upstream→downstream.
  const deps: { up: string; down: string }[] = []
  const depSeen = new Set<string>()
  const touchesDep = new Set<string>()
  for (const e of edges) {
    if (e.kind !== 'depends_on' || e.fromId === e.toId) continue
    if (!vis.has(e.fromId) || !vis.has(e.toId)) continue
    const key = `${e.toId}->${e.fromId}`
    if (depSeen.has(key)) continue
    depSeen.add(key)
    deps.push({ up: e.toId, down: e.fromId })
    touchesDep.add(e.fromId)
    touchesDep.add(e.toId)
  }

  // Chains: loose children (no dep edges, not expanded) of each expanded
  // parent get stitched column-wise into a narrow grid with invisible
  // edges, instead of one endless rank row under the parent. Vertical-
  // leaning (few columns) keeps wide components inside the screen.
  const chains: { a: string; b: string }[] = []
  const chainTail = new Set<string>() // loose-grid members below the first row
  for (const p of expanded) {
    const loose = renderableChildren(index, p, showArchived)
      .map((c) => c.id)
      .filter((id) => !touchesDep.has(id) && !expanded.has(id))
    if (loose.length < 2) continue
    const ncols = Math.max(1, Math.round(Math.sqrt(loose.length / 2)))
    for (let i = 0; i + ncols < loose.length; i++) {
      chains.push({ a: loose[i]!, b: loose[i + ncols]! })
      chainTail.add(loose[i + ncols]!)
    }
  }

  // Containment: expanded parent → each visible child — except loose-grid
  // members below the first row (an edge into every grid cell is noise;
  // the chain columns already read as one group hanging off the parent).
  const containment: ContainmentPair[] = []
  for (const p of expanded) {
    for (const c of renderableChildren(index, p, showArchived)) {
      if (chainTail.has(c.id)) continue
      containment.push({ p, c: c.id })
    }
  }

  // ── Connected components (deps ∪ containment ∪ chains) ───────────────
  const uf = new Map<string, string>()
  for (const id of vis) uf.set(id, id)
  const union = (a: string, b: string): void => {
    const ra = findRoot(uf, a)
    const rb = findRoot(uf, b)
    if (ra !== rb) uf.set(ra, rb)
  }
  for (const d of deps) union(d.up, d.down)
  for (const c of containment) union(c.p, c.c)
  for (const c of chains) union(c.a, c.b)

  const members = new Map<string, string[]>()
  for (const n of visible) {
    const r = findRoot(uf, n.id)
    let arr = members.get(r)
    if (!arr) {
      arr = []
      members.set(r, arr)
    }
    arr.push(n.id)
  }

  // ── Lay out each component; singles stay bare cards ───────────────────
  const nodeById = new Map(visible.map((n) => [n.id, n]))
  const nodes = new Map<string, PlacedNode>()
  const routes = new Map<string, Pt[]>()

  interface Block {
    id: string
    size: Size
    comp: ComponentResult | null // null = single card
  }
  const blocks: Block[] = []
  for (const [root, ids] of members) {
    if (ids.length === 1) {
      blocks.push({ id: root, size: cardSize(sizes, nodeById.get(ids[0]!)!), comp: null })
      continue
    }
    const idSet = new Set(ids)
    const items: Item[] = ids.map((id) => ({ id, size: cardSize(sizes, nodeById.get(id)!) }))
    // Order matters: deps LAST so they win duplicate (v,w) pairs.
    const gEdges: GEdge[] = [
      ...chains
        .filter((c) => idSet.has(c.a))
        .map((c) => ({ v: c.a, w: c.b, key: null, weight: 1 })),
      ...containment
        .filter((c) => idSet.has(c.p))
        .map((c) => ({ v: c.p, w: c.c, key: `contain:${c.p}->${c.c}`, weight: 1 })),
      ...deps
        .filter((d) => idSet.has(d.up))
        .map((d) => ({ v: d.up, w: d.down, key: `${d.up}->${d.down}`, weight: 2 })),
    ]
    const comp = dagreLayout(items, gEdges, rankdir)
    blocks.push({ id: root, size: comp.size, comp })
  }

  // ── Float the blocks; emit absolute geometry ──────────────────────────
  const packed = packLayout(blocks, GRID_GAP, Math.max(320, maxWidth))
  for (const b of blocks) {
    const origin = packed.pos.get(b.id)!
    if (!b.comp) {
      const r = { x: origin.x, y: origin.y, w: origin.w, h: origin.h }
      nodes.set(b.id, { rel: r, abs: r, expanded: expanded.has(b.id) })
      continue
    }
    for (const [id, r] of b.comp.pos) {
      const abs = { x: origin.x + r.x, y: origin.y + r.y, w: r.w, h: r.h }
      nodes.set(id, { rel: abs, abs, expanded: expanded.has(id) })
    }
    for (const [key, pts] of b.comp.routes) {
      routes.set(
        key,
        pts.map((p) => ({ x: origin.x + p.x, y: origin.y + p.y })),
      )
    }
  }

  return { nodes, routes, containment, rootSize: packed.size }
}

export const EMPTY_LAYOUT: DagLayout = {
  nodes: new Map(),
  routes: new Map(),
  containment: [],
  rootSize: { w: 0, h: 0 },
}
