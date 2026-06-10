// Stable ("anchored") layout for the execution DAG — local insert on expand.
//
// The global baseline (computeLayout) re-ranks and re-packs the WHOLE graph
// on every visibility change, so expanding one node teleports every other
// card. This engine implements the graph-playground discipline instead
// (graph-playground.aisloppy.com — the layout-stability lab; its "inflate"
// strategy blooms children locally and only displaces neighbours to make
// room, its lane strategy reserves slots so siblings never move):
//
//   * already-placed nodes keep their positions — the stable skeleton;
//   * newly revealed nodes form a CLUSTER laid out locally with the exact
//     same dagre/chain/pack machinery (computeLayout over a sub-index
//     rooted at the expanded parent), then inserted into the first free
//     pocket below the parent card — sibling drift is 0px by construction
//     (the canvas grows downward, so a free pocket always exists);
//   * collapse releases the cluster's space and touches nothing else;
//   * reset() forgets the skeleton — the next compute is a full global
//     re-layout (wired to the explicit "re-layout" tidy button).
//
// Clusters re-lay themselves locally (members only) when their member
// sizes, internal dep edges, or membership change; a cluster follows its
// anchor if the anchor's own cluster moved it. Cross-cluster dep edges get
// no precomputed route — the EdgeLayer's Manhattan router handles them —
// and cross-cluster containment edges are synthesized here via routeCross.
//
// Stateful by design (stability needs memory); framework-free and
// DOM-free — bun-testable via createStableLayout().

import { buildIndex, type DagNode } from './dag'
import {
  buildVisibleGraph,
  cardSizeOf,
  computeLayout,
  GRID_GAP,
  RANK_SEP,
  type DagLayout,
  type PlacedNode,
  type Pt,
  type Rect,
} from './layout'
import { routeCross, polylineHitsRect } from './route'
import type { LayoutInput } from './layouts/types'

interface Cluster {
  /** Anchor card id the cluster hangs under; null = the root cluster (0,0). */
  anchorId: string | null
  /** Frozen member set — the ids whose geometry this cluster owns. */
  members: string[]
  /** Members that were expanded when their children joined THIS cluster. */
  subOpen: Set<string>
  /** Staleness fingerprint: member sizes + internal deps + sub-open set. */
  key: string
  /** Canvas origin of the cluster's local coordinate space. */
  origin: Pt
  /** Anchor geometry at last placement — placement follows a moved anchor. */
  anchorRect: Rect | null
  /** Local layout (member rects + routes in cluster coords). */
  local: DagLayout | null
  /** Origin has been assigned at least once. */
  placed: boolean
}

const rectsEqual = (a: Rect, b: Rect): boolean =>
  Math.abs(a.x - b.x) < 0.5 &&
  Math.abs(a.y - b.y) < 0.5 &&
  Math.abs(a.w - b.w) < 0.5 &&
  Math.abs(a.h - b.h) < 0.5

const intersects = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

export interface StableLayout {
  compute: (input: LayoutInput) => DagLayout
  /** Forget the skeleton — the next compute is a full global re-layout. */
  reset: () => void
}

export function createStableLayout(): StableLayout {
  let clusters: Cluster[] = []

  const reset = (): void => {
    clusters = []
  }

  const compute = (input: LayoutInput): DagLayout => {
    const { index, open, showArchived, edges, sizes } = input
    const maxW = Math.max(320, input.viewportW)
    const vg = buildVisibleGraph(index, open, showArchived, edges)
    const visSet = new Set(vg.nodes.map((n) => n.id))

    // ── Departures: collapse/archive drops members; empty clusters die ────
    for (const c of clusters) {
      if (c.members.some((id) => !visSet.has(id))) {
        c.members = c.members.filter((id) => visSet.has(id))
        c.subOpen = new Set([...c.subOpen].filter((id) => visSet.has(id)))
      }
    }
    clusters = clusters.filter((c) => c.members.length > 0)

    // ── Arrivals: group newly visible ids by nearest already-placed
    //    ancestor (the expanded parent; reveal chains share one anchor) ────
    const owned = new Set<string>()
    for (const c of clusters) for (const id of c.members) owned.add(id)
    const groups = new Map<string | null, string[]>()
    for (const n of vg.nodes) {
      if (owned.has(n.id)) continue
      let anchor: string | null = null
      let p = n.parentId
      while (p && p !== index.rootId) {
        if (owned.has(p)) {
          anchor = p
          break
        }
        p = index.byId.get(p)?.parentId ?? null
      }
      const g = groups.get(anchor)
      if (g) g.push(n.id)
      else groups.set(anchor, [n.id])
    }
    // Top-level arrivals join (or create) the root cluster.
    const rootAdds = groups.get(null)
    if (rootAdds) {
      groups.delete(null)
      const root = clusters.find((c) => c.anchorId === null)
      const expandedAdds = rootAdds.filter((id) => vg.expanded.has(id))
      if (root) {
        root.members.push(...rootAdds)
        for (const id of expandedAdds) root.subOpen.add(id)
      } else {
        clusters.unshift({
          anchorId: null,
          members: rootAdds,
          subOpen: new Set(expandedAdds),
          key: '',
          origin: { x: 0, y: 0 },
          anchorRect: null,
          local: null,
          placed: true,
        })
      }
    }
    for (const [anchor, ids] of groups) {
      clusters.push({
        anchorId: anchor,
        members: ids,
        subOpen: new Set(ids.filter((id) => vg.expanded.has(id))),
        key: '',
        origin: { x: 0, y: 0 },
        anchorRect: null,
        local: null,
        placed: false,
      })
    }

    // ── Staleness fingerprint ──────────────────────────────────────────────
    const keyOf = (c: Cluster): string => {
      // Sizes quantized to 8px: toggling a node mutates its own card a few
      // pixels (▸→▾ chip, dashed border) and that must NOT re-pack its
      // home cluster — the gaps (nodesep 16) absorb sub-bucket drift.
      const sizeKey = c.members
        .map((id) => {
          const n = index.byId.get(id)
          const s = n ? cardSizeOf(sizes, n) : { w: 0, h: 0 }
          return `${id}:${Math.round(s.w / 8)}x${Math.round(s.h / 8)}`
        })
        .join('|')
      const mset = new Set(c.members)
      const depKey = vg.deps
        .filter((d) => mset.has(d.up) && mset.has(d.down))
        .map((d) => `${d.up}>${d.down}`)
        .sort()
        .join(',')
      const openKey = [...c.subOpen].sort().join(',')
      // Deliberately NOT keyed on the viewport: a resize (or a scrollbar
      // appearing) must not reshuffle placed nodes — the re-layout button
      // is the way to re-wrap after resizing.
      return `${sizeKey}#${depKey}#${openKey}`
    }

    // ── Phase A: refresh stale local layouts (members only, full reuse of
    //    the dagre/chain/pack machinery via a sub-index) ────────────────────
    const dirty = new Set<Cluster>()
    for (const c of clusters) {
      const key = keyOf(c)
      if (key === c.key && c.local) continue
      const rootFor = c.anchorId ?? index.rootId
      const rootNode = index.byId.get(rootFor)
      const nodes: DagNode[] = rootNode ? [rootNode] : []
      for (const id of c.members) {
        const n = index.byId.get(id)
        if (n) nodes.push(n)
      }
      const sub = buildIndex(nodes, rootFor)
      // showArchived=true: membership already encodes the archive filter.
      c.local = computeLayout(sub, c.subOpen, true, edges, sizes, maxW, 'TB')
      c.key = key
      dirty.add(c)
    }

    // ── Phase B: placement. Root sits at (0,0); anchored clusters keep
    //    their origin unless stale or their anchor moved, then re-pocket ───
    const clusterOf = new Map<string, Cluster>()
    for (const c of clusters) for (const id of c.members) clusterOf.set(id, c)

    const rectOf = (id: string): Rect | null => {
      const c = clusterOf.get(id)
      const r = c?.local?.nodes.get(id)?.rel
      if (!c || !r) return null
      return { x: c.origin.x + r.x, y: c.origin.y + r.y, w: r.w, h: r.h }
    }

    const obstaclesExcluding = (self: Cluster): Rect[] => {
      const out: Rect[] = []
      for (const c of clusters) {
        if (c === self || !c.placed || !c.local) continue
        for (const r of c.local.nodes.values()) {
          out.push({ x: c.origin.x + r.rel.x, y: c.origin.y + r.rel.y, w: r.rel.w, h: r.rel.h })
        }
      }
      return out
    }

    const freeAt = (c: Cluster, origin: Pt, obstacles: readonly Rect[]): boolean => {
      const box: Rect = {
        x: origin.x - GRID_GAP,
        y: origin.y - GRID_GAP,
        w: c.local!.rootSize.w + 2 * GRID_GAP,
        h: c.local!.rootSize.h + 2 * GRID_GAP,
      }
      return !obstacles.some((r) => intersects(box, r))
    }

    /** First free pocket at the ideal x, scanning downward — unrelated
     *  nodes never move; the canvas just grows. */
    const scanDown = (c: Cluster, ideal: Pt, obstacles: readonly Rect[]): Pt => {
      const x = ideal.x
      let y = ideal.y
      for (let i = 0; i < 1000; i++) {
        const box: Rect = {
          x: x - GRID_GAP,
          y: y - GRID_GAP,
          w: c.local!.rootSize.w + 2 * GRID_GAP,
          h: c.local!.rootSize.h + 2 * GRID_GAP,
        }
        let bottom = -Infinity
        for (const r of obstacles) {
          if (intersects(box, r)) bottom = Math.max(bottom, r.y + r.h)
        }
        if (bottom === -Infinity) return { x, y }
        y = bottom + GRID_GAP
      }
      return { x, y }
    }

    for (const c of clusters) {
      if (c.anchorId === null) {
        c.origin = { x: 0, y: 0 }
        c.placed = true
        continue
      }
      const anchor = rectOf(c.anchorId)
      if (!anchor) continue // anchor unplaceable — keep whatever we had
      const anchorMoved = !c.anchorRect || !rectsEqual(anchor, c.anchorRect)
      if (c.placed && !dirty.has(c) && !anchorMoved) continue

      const obstacles = obstaclesExcluding(c)
      const w = c.local!.rootSize.w
      const idealX = Math.max(0, Math.min(anchor.x + anchor.w / 2 - w / 2, maxW - w))
      const ideal: Pt = { x: idealX, y: anchor.y + anchor.h + RANK_SEP }
      c.origin =
        c.placed && !anchorMoved && freeAt(c, c.origin, obstacles)
          ? c.origin
          : scanDown(c, ideal, obstacles)
      c.anchorRect = anchor
      c.placed = true
    }

    // ── Assemble the global layout ─────────────────────────────────────────
    const nodes = new Map<string, PlacedNode>()
    const routes = new Map<string, Pt[]>()
    let w = 0
    let h = 0
    for (const c of clusters) {
      if (!c.local) continue
      for (const [id, p] of c.local.nodes) {
        const rel: Rect = {
          x: c.origin.x + p.rel.x,
          y: c.origin.y + p.rel.y,
          w: p.rel.w,
          h: p.rel.h,
        }
        nodes.set(id, { rel, abs: rel, expanded: vg.expanded.has(id) })
        w = Math.max(w, rel.x + rel.w)
        h = Math.max(h, rel.y + rel.h)
      }
      for (const [key, pts] of c.local.routes) {
        const moved = pts.map((q) => ({ x: c.origin.x + q.x, y: c.origin.y + q.y }))
        routes.set(key, moved)
        for (const q of moved) {
          w = Math.max(w, q.x)
          h = Math.max(h, q.y)
        }
      }
    }

    // Containment edges that cross a cluster boundary (expanded parent in
    // one cluster, children in another) have no dagre route — synthesize a
    // straight border-to-border tie. Containment is decoration: EdgeLayer
    // validates routes against the cards and silently drops dirty ones, so
    // most pairs cost nothing here (Manhattan-routing each pair against
    // every card was an AUTHZ-scale perf trap). EXCEPT: every expanded
    // parent keeps at least one rendered tie — when all of a parent's
    // straight lines are dirty (the pocket scan parked the cluster past
    // other cards), the nearest child gets a properly routed elbow.
    const allRects: { id: string; r: Rect }[] = []
    for (const [id, pl] of nodes) allRects.push({ id, r: pl.rel })
    const bandObstacles = (p: string, c: string, a: Rect, b: Rect): Rect[] => {
      const pad = 60
      const band: Rect = {
        x: Math.min(a.x, b.x) - pad,
        y: Math.min(a.y, b.y) - pad,
        w: Math.max(a.x + a.w, b.x + b.w) - Math.min(a.x, b.x) + 2 * pad,
        h: Math.max(a.y + a.h, b.y + b.h) - Math.min(a.y, b.y) + 2 * pad,
      }
      const out: Rect[] = []
      for (const { id, r } of allRects) {
        if (id !== p && id !== c && intersects(band, r)) out.push(r)
      }
      return out
    }
    const synthByParent = new Map<string, { c: string; a: Rect; b: Rect }[]>()
    for (const pair of vg.containment) {
      if (routes.has(`contain:${pair.p}->${pair.c}`)) continue
      const a = nodes.get(pair.p)?.rel
      const b = nodes.get(pair.c)?.rel
      if (!a || !b) continue
      const g = synthByParent.get(pair.p)
      if (g) g.push({ c: pair.c, a, b })
      else synthByParent.set(pair.p, [{ c: pair.c, a, b }])
    }
    for (const [p, pairs] of synthByParent) {
      let clean = false
      for (const { c, a, b } of pairs) {
        const direct: Pt[] = [
          { x: a.x + a.w / 2, y: a.y + a.h },
          { x: b.x + b.w / 2, y: b.y },
        ]
        if (!clean && !polylineHitsRect(direct, bandObstacles(p, c, a, b))) clean = true
        routes.set(`contain:${p}->${c}`, direct)
      }
      if (!clean && pairs.length > 0) {
        // Route the tie to the nearest child around the obstacles.
        const nearest = pairs.reduce((best, cur) =>
          Math.hypot(cur.b.x - cur.a.x, cur.b.y - cur.a.y) <
          Math.hypot(best.b.x - best.a.x, best.b.y - best.a.y)
            ? cur
            : best,
        )
        routes.set(
          `contain:${p}->${nearest.c}`,
          routeCross(nearest.a, nearest.b, bandObstacles(p, nearest.c, nearest.a, nearest.b)),
        )
      }
    }

    return { nodes, routes, containment: vg.containment, rootSize: { w, h } }
  }

  return { compute, reset }
}

// The app's singleton (one DagView); tests create their own instances.
const engine = createStableLayout()
export const stableCompute = engine.compute
export const resetStableLayout = engine.reset
