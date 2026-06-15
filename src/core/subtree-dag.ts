// Pure logic for the dossier Execution DAG's "All" depth (TE-12) — the full
// transitive subtree down to the leaves, containment expressed as nested
// soft hulls, dependency edges across the WHOLE subtree.
//
// Approach: RECURSIVE NESTED COHORT LAYOUT. Each scope's renderable children
// are laid out with their own small dagre graph (TE-9 flip: prerequisites
// above dependents, exactly like layoutScopeDag); a child that has children
// of its own renders as a HULL — a soft rounded group rect with a header
// strip — sized to its recursively laid-out content. Per-cohort dagre keeps
// every individual graph tiny, so a ~79-node subtree stays legible.
//
// Cross-cohort dependency edges still shape the picture two ways:
//   * RANKING: every depends_on/blocks edge is LIFTED onto each cohort it
//     spans (projected to its endpoints' ancestors within that cohort) as an
//     invisible ranking edge — a leaf in group A depending on a leaf in
//     group B pushes hull B above hull A, so the whole view reads
//     top-to-bottom as execution order (TE-9) at every nesting level.
//   * RENDERING: intra-cohort edges keep their dagre routes; cross-cohort
//     edges are drawn as overlay curves between the real endpoints'
//     absolute rects, marked `cross` (rendered muted, no label).
//
// Framework-free and DOM-free — everything here is bun-testable.

import dagre from '@dagrejs/dagre'
import { renderableChildren, type DagEdge, type DagIndex, type DagNode } from './dag'
import { collapseThroughHidden, keepWithAncestors } from './lens'
import {
  codeOf,
  scopeEdges,
  wrapLabel,
  type ScopeDagEdge,
  type ScopeDagHull,
  type ScopeDagLayout,
  type ScopeDagNode,
} from './dossier'
import { packLayout, type Pt } from './layout'

/** Inner padding between a hull's border and its content. */
export const HULL_PAD = 12
/** The hull's header strip (status dot + label) above the content. */
export const HULL_HEADER = 24
/** Width budget a cohort packs into — dependency components rank with
 *  dagre, then components and loose members FLOAT side by side via the
 *  skyline packer (layout.ts) instead of one endless dagre rank row.
 *  Deeper cohorts get a narrower budget so hulls grow DOWN, not sideways
 *  (vertical scroll is natural; horizontal is soup). A genuinely wide
 *  single component still scrolls. TE-16 tightened both budgets ("tall
 *  over wide"): 1280→760 top-level, 720→440 nested. */
const packAvail = (depth: number): number => (depth === 0 ? 760 : 440)
/** Gap between packed blocks within a cohort. */
const PACK_GAP = 16

// ─── Subtree membership ─────────────────────────────────────────────────────

export interface SubtreeScope {
  /** Every renderable descendant of the scope root (the root excluded). */
  ids: Set<string>
  /** child -> parent within the subtree (top cohort's parent = the root). */
  parentOf: Map<string, string>
}

/** Collect the renderable subtree under `rootId` (archived pruning matches
 *  renderableChildren: a hidden archived node hides its whole subtree).
 *  Cycle-safe. */
export function subtreeScope(
  index: DagIndex,
  rootId: string,
  showArchived: boolean,
): SubtreeScope {
  const ids = new Set<string>()
  const parentOf = new Map<string, string>()
  const walk = (pid: string): void => {
    for (const c of renderableChildren(index, pid, showArchived)) {
      if (ids.has(c.id) || c.id === rootId) continue
      ids.add(c.id)
      parentOf.set(c.id, pid)
      walk(c.id)
    }
  }
  walk(rootId)
  return { ids, parentOf }
}

/**
 * The ancestor of `id` that is a DIRECT child of `cohortPid` — `id` itself
 * when it is one. Null when `id` does not sit under `cohortPid`.
 */
export function projectToCohort(
  parentOf: ReadonlyMap<string, string>,
  cohortPid: string,
  id: string,
): string | null {
  let cur = id
  for (let hop = 0; hop < 4096; hop++) {
    const p = parentOf.get(cur)
    if (p === undefined) return null
    if (p === cohortPid) return cur
    cur = p
  }
  return null
}

// ─── Sizing ─────────────────────────────────────────────────────────────────

/** Leaf node box. Depth-0 leaves match the Direct view's sizing exactly;
 *  deeper leaves shrink a step (smaller nodes at depth keep big subtrees
 *  on screen). */
function leafBox(title: string, depth: number): { w: number; h: number; lines: string[] } {
  const deep = depth > 0
  const lines = wrapLabel(codeOf(title), deep ? 16 : 20)
  const maxLen = lines.reduce((m, l) => Math.max(m, l.length), 0)
  const w = maxLen * (deep ? 6.0 : 6.6) + (deep ? 20 : 26)
  return {
    w: Math.max(w, deep ? 56 : 64),
    h: lines.length * (deep ? 13 : 14) + (deep ? 24 : 26),
    lines,
  }
}

// ─── The layout ─────────────────────────────────────────────────────────────

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

interface CohortOut {
  w: number
  h: number
  nodes: ScopeDagNode[]
  hulls: ScopeDagHull[]
  edges: ScopeDagEdge[]
  /** Absolute (cohort-local, offset up the recursion) rect of EVERY member,
   *  leaf or hull — cross-cohort edge anchors. */
  rects: Map<string, Rect>
}

/**
 * Lay out the FULL renderable subtree under `rootId` (the scope facet
 * itself excluded, same contract as layoutScopeDag). Returns null for a
 * leaf scope. The result is ScopeDagLayout-compatible: `nodes` are the
 * LEAVES (with `depth`), `hulls` are the internal scopes (paint order:
 * outermost first), `edges` carry both routed intra-cohort edges and
 * `cross`-marked overlay edges.
 */
export function layoutSubtreeDag(
  index: DagIndex,
  rootId: string,
  edges: readonly DagEdge[],
  showArchived: boolean,
  /** TE-16 hide-mode: render only nodes passing `keep` — plus containers
   *  kept as STRUCTURE because a descendant passes (hulls with passing
   *  leaves must still draw). depends_on chains through hidden nodes
   *  collapse to dashed elided edges. Omitted = render everything. */
  keep?: (n: DagNode) => boolean,
): ScopeDagLayout | null {
  const scope = subtreeScope(index, rootId, showArchived)
  if (scope.ids.size === 0) return null
  // Hide-mode membership: passing nodes + their ancestor containers.
  let rendered = scope.ids
  if (keep) {
    rendered = keepWithAncestors(scope.ids, scope.parentOf, (id) => {
      const n = index.byId.get(id)
      return !!n && keep(n)
    })
    if (rendered.size === 0) return null
  }
  // One dedup pass over the whole subtree (same rules as the Direct view);
  // hide-mode then collapses depends_on chains through hidden nodes.
  const scoped =
    rendered === scope.ids
      ? scopeEdges(scope.ids, edges)
      : collapseThroughHidden(
          scopeEdges(scope.ids, edges),
          scope.ids,
          new Set([...scope.ids].filter((id) => !rendered.has(id))),
        )
  const routed = new Set<DagEdge>()
  let seq = 0

  const layoutCohort = (pid: string, depth: number): CohortOut | null => {
    const kids = renderableChildren(index, pid, showArchived).filter(
      (k) => rendered.has(k.id),
    )
    if (kids.length === 0) return null

    // ── Member boxes: recursive hulls or leaf cards ─────────────────────
    const inner = new Map<string, CohortOut>()
    const sizeOf = new Map<string, { w: number; h: number }>()
    const linesOf = new Map<string, string[]>()
    for (const k of kids) {
      const sub = layoutCohort(k.id, depth + 1)
      if (sub) {
        inner.set(k.id, sub)
        // The hull must fit its content AND its header label.
        const label = codeOf(k.title)
        sizeOf.set(k.id, {
          w: Math.max(sub.w + HULL_PAD * 2, label.length * 5.9 + 34),
          h: sub.h + HULL_HEADER + HULL_PAD,
        })
      } else {
        const box = leafBox(k.title, depth)
        sizeOf.set(k.id, { w: box.w, h: box.h })
        linesOf.set(k.id, box.lines)
      }
    }

    // ── Cohort edges: direct (rendered) + lifted (invisible ranking) ────
    // Direct edges (both endpoints in this cohort) render with dagre
    // routes (TE-9 flip for depends_on, labels at depth 0 only).
    // Everything deeper LIFTS to this cohort as a ranking-only edge.
    interface DirectE {
      e: DagEdge
      flip: boolean
    }
    const directs: DirectE[] = []
    const lifts: { up: string; down: string }[] = []
    const liftSeen = new Set<string>()
    for (const e of scoped) {
      const pf = projectToCohort(scope.parentOf, pid, e.fromId)
      const pt = projectToCohort(scope.parentOf, pid, e.toId)
      if (!pf || !pt || pf === pt) continue
      if (pf === e.fromId && pt === e.toId) {
        directs.push({ e, flip: e.kind === 'depends_on' })
        routed.add(e)
        continue
      }
      // Only execution-order kinds rank (TE-9); relates/duplicates carry
      // no order semantics across groups.
      if (e.kind !== 'depends_on' && e.kind !== 'blocks') continue
      // depends_on stores dependent→prerequisite: the ranker wants the
      // prerequisite's group above, so the lifted pair flips too.
      const [up, down] = e.kind === 'depends_on' ? [pt, pf] : [pf, pt]
      const lk = `${up}|${down}`
      if (liftSeen.has(lk)) continue
      liftSeen.add(lk)
      lifts.push({ up, down })
    }

    // ── Connected components over the cohort edges ──────────────────────
    // One dagre graph PER component, then components and loose members
    // float via the skyline packer — without this, dagre puts every
    // unconnected hull in one rank row and the canvas explodes sideways.
    const uf = new Map<string, string>(kids.map((k) => [k.id, k.id]))
    const find = (id: string): string => {
      let r = id
      while (uf.get(r) !== r) r = uf.get(r)!
      let cur = id
      while (uf.get(cur) !== r) {
        const next = uf.get(cur)!
        uf.set(cur, r)
        cur = next
      }
      return r
    }
    const union = (a: string, b: string): void => {
      const ra = find(a)
      const rb = find(b)
      if (ra !== rb) uf.set(ra, rb)
    }
    for (const d of directs) union(d.e.fromId, d.e.toId)
    for (const l of lifts) union(l.up, l.down)

    const compOf = new Map<string, string[]>()
    for (const k of kids) {
      const r = find(k.id)
      const arr = compOf.get(r) ?? []
      arr.push(k.id)
      compOf.set(r, arr)
    }

    interface Block {
      id: string
      size: { w: number; h: number }
      /** Member rects + rendered edges, block-local. Null = a single card. */
      placed: { rects: Map<string, Rect>; edges: ScopeDagEdge[] } | null
    }
    const blocks: Block[] = []
    for (const [comp, ids] of compOf) {
      if (ids.length === 1) {
        blocks.push({ id: comp, size: sizeOf.get(ids[0]!)!, placed: null })
        continue
      }
      const idSet = new Set(ids)
      const g = new dagre.graphlib.Graph({ multigraph: true })
      g.setGraph({
        rankdir: 'TB',
        nodesep: depth === 0 ? 22 : 14,
        ranksep: depth === 0 ? 44 : 30,
        edgesep: 10,
        marginx: 4,
        marginy: 4,
      })
      g.setDefaultEdgeLabel(() => ({}))
      for (const id of ids) {
        const sz = sizeOf.get(id)!
        g.setNode(id, { width: sz.w, height: sz.h })
      }
      for (const d of directs) {
        if (!idSet.has(d.e.fromId)) continue
        g.setEdge(
          d.flip ? d.e.toId : d.e.fromId,
          d.flip ? d.e.fromId : d.e.toId,
          depth === 0
            ? { width: 52, height: 12, labelpos: 'c', e: d.e, flip: d.flip, render: true, labeled: true }
            : { width: 8, height: 8, e: d.e, flip: d.flip, render: true, labeled: false },
          'd' + seq++,
        )
      }
      for (const l of lifts) {
        if (!idSet.has(l.up)) continue
        g.setEdge(l.up, l.down, { width: 1, height: 1, render: false }, 'l' + seq++)
      }
      dagre.layout(g)

      const gi = g.graph() as { width?: number; height?: number }
      const rects = new Map<string, Rect>()
      for (const id of ids) {
        const nd = g.node(id) as unknown as { x: number; y: number; width: number; height: number }
        rects.set(id, {
          x: nd.x - nd.width / 2,
          y: nd.y - nd.height / 2,
          w: nd.width,
          h: nd.height,
        })
      }
      const compEdges: ScopeDagEdge[] = []
      for (const ek of g.edges()) {
        const ed = g.edge(ek) as unknown as {
          points?: Pt[]
          x?: number
          y?: number
          e?: DagEdge
          flip?: boolean
          render?: boolean
          labeled?: boolean
        }
        if (!ed.render || !ed.e) continue
        const pts = ed.points ?? []
        compEdges.push({
          key: `${ed.e.kind}:${ed.e.fromId}->${ed.e.toId}#${seq++}`,
          fromId: ed.e.fromId,
          toId: ed.e.toId,
          kind: ed.e.kind,
          // TE-20: flipped (depends_on) routes RENDER as ranked — the
          // arrowhead lands on the DEPENDENT ("needed by", with the flow).
          points: pts,
          // Labels render at depth 0 only — deep cohorts stay clean.
          labelX: ed.labeled ? (ed.x ?? null) : null,
          labelY: ed.labeled ? (ed.y ?? null) : null,
          elided: ed.e.elided === true ? true : undefined,
        })
      }
      blocks.push({
        id: comp,
        size: { w: Math.ceil(gi.width ?? 0), h: Math.ceil(gi.height ?? 0) },
        placed: { rects, edges: compEdges },
      })
    }

    // ── Pack the blocks; assemble cohort-local geometry ──────────────────
    const packed = packLayout(blocks, PACK_GAP, packAvail(depth))
    const mx = depth === 0 ? 16 : 0
    const my = depth === 0 ? 18 : 0
    const out: CohortOut = {
      w: Math.max(Math.ceil(packed.size.w) + 2 * mx, 60),
      h: Math.max(Math.ceil(packed.size.h) + 2 * my, 40),
      nodes: [],
      hulls: [],
      edges: [],
      rects: new Map(),
    }

    const place = (id: string, r: Rect): void => {
      out.rects.set(id, r)
      const sub = inner.get(id)
      if (sub) {
        const k = index.byId.get(id)
        // Hulls push parent-first so painting order nests correctly.
        out.hulls.push({
          id,
          x: r.x,
          y: r.y,
          w: r.w,
          h: r.h,
          depth,
          label: codeOf(k?.title ?? id),
        })
        const dx = r.x + HULL_PAD
        const dy = r.y + HULL_HEADER
        for (const n2 of sub.nodes) out.nodes.push({ ...n2, x: n2.x + dx, y: n2.y + dy })
        for (const h2 of sub.hulls) out.hulls.push({ ...h2, x: h2.x + dx, y: h2.y + dy })
        for (const e2 of sub.edges) {
          out.edges.push({
            ...e2,
            points: e2.points.map((p) => ({ x: p.x + dx, y: p.y + dy })),
            labelX: e2.labelX === null ? null : e2.labelX + dx,
            labelY: e2.labelY === null ? null : e2.labelY + dy,
          })
        }
        for (const [rid, r2] of sub.rects) {
          out.rects.set(rid, { ...r2, x: r2.x + dx, y: r2.y + dy })
        }
      } else {
        out.nodes.push({
          id,
          x: r.x,
          y: r.y,
          w: r.w,
          h: r.h,
          lines: linesOf.get(id) ?? [codeOf(index.byId.get(id)?.title ?? id)],
          depth,
        })
      }
    }

    for (const b of blocks) {
      const origin = packed.pos.get(b.id)!
      const ox = origin.x + mx
      const oy = origin.y + my
      if (!b.placed) {
        place(b.id, { x: ox, y: oy, w: b.size.w, h: b.size.h })
        continue
      }
      for (const [id, r] of b.placed.rects) {
        place(id, { x: ox + r.x, y: oy + r.y, w: r.w, h: r.h })
      }
      for (const e2 of b.placed.edges) {
        out.edges.push({
          ...e2,
          points: e2.points.map((p) => ({ x: p.x + ox, y: p.y + oy })),
          labelX: e2.labelX === null ? null : e2.labelX + ox,
          labelY: e2.labelY === null ? null : e2.labelY + oy,
        })
      }
    }
    return out
  }

  const top = layoutCohort(rootId, 0)
  if (!top) return null

  // Cross-cohort edges: overlay curves between the real endpoints' rects.
  // TE-20: depends_on overlays route prerequisite → dependent like the
  // dagre-ranked edges — the arrowhead points at the next work.
  for (const e of scoped) {
    if (routed.has(e)) continue
    const a = top.rects.get(e.fromId)
    const b = top.rects.get(e.toId)
    if (!a || !b) continue
    top.edges.push({
      key: `${e.kind}:${e.fromId}->${e.toId}#x${seq++}`,
      fromId: e.fromId,
      toId: e.toId,
      kind: e.kind,
      points: e.kind === 'depends_on' ? crossRoute(b, a) : crossRoute(a, b),
      labelX: null,
      labelY: null,
      cross: true,
      elided: e.elided === true ? true : undefined,
    })
  }

  return { width: top.w, height: top.h, nodes: top.nodes, edges: top.edges, hulls: top.hulls }
}

/**
 * A gentle 3-point curve between two rects, attached to the facing sides
 * (top/bottom when the pair is mostly vertical, left/right otherwise) with
 * a small deterministic bow so the overlay reads as an overlay.
 */
export function crossRoute(a: Rect, b: Rect): Pt[] {
  const ac = { x: a.x + a.w / 2, y: a.y + a.h / 2 }
  const bc = { x: b.x + b.w / 2, y: b.y + b.h / 2 }
  const vertical = Math.abs(bc.y - ac.y) >= Math.abs(bc.x - ac.x)
  let p0: Pt
  let p1: Pt
  if (vertical) {
    const down = bc.y > ac.y
    p0 = { x: ac.x, y: down ? a.y + a.h : a.y }
    p1 = { x: bc.x, y: down ? b.y : b.y + b.h }
  } else {
    const right = bc.x > ac.x
    p0 = { x: right ? a.x + a.w : a.x, y: ac.y }
    p1 = { x: right ? b.x : b.x + b.w, y: bc.y }
  }
  const mid = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 }
  if (vertical) mid.x += 14
  else mid.y += 14
  return [p0, mid, p1]
}
