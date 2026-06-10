// Cross-container edge routing + path rendering helpers.
//
// Intra-container edges come straight from dagre (core/layout.ts). Edges
// whose endpoints live in DIFFERENT containers are routed here: exit the
// source from the boundary side facing the target, enter the target on its
// facing side, and find an orthogonal (Manhattan) path that goes AROUND
// node cards — A* over the sparse grid induced by obstacle boundaries.
// Crossing box borders is fine (and unavoidable); passing through a node
// card is not. Foreign box interiors carry a soft cost so routes prefer
// the channels between boxes when one exists.
//
// Pure geometry — bun-testable.

import type { Pt, Rect } from './layout'

/** Clearance kept between a route and any card it passes. */
const MARGIN = 10
/** Obstacles block slightly inside the MARGIN lines so grid lanes at ±MARGIN stay legal. */
const BLOCK_INFLATE = MARGIN - 2
/** A* cost for each 90° turn — fewer corners reads more mermaid. */
const BEND_COST = 24
/** Soft multiplier for traveling inside a box that owns neither endpoint. */
const FOREIGN_BOX_FACTOR = 0.6
/** Only obstacles near the endpoints participate (keeps the grid small). */
const SEARCH_SLACK = 140

const cx = (r: Rect): number => r.x + r.w / 2
const cy = (r: Rect): number => r.y + r.h / 2

export function rectContains(r: Rect, p: Pt): boolean {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h
}

function inflate(r: Rect, by: number): Rect {
  return { x: r.x - by, y: r.y - by, w: r.w + 2 * by, h: r.h + 2 * by }
}

function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/** Does an axis-aligned segment penetrate the rect's interior? */
export function segmentIntersectsRect(a: Pt, b: Pt, r: Rect): boolean {
  const x1 = Math.min(a.x, b.x)
  const x2 = Math.max(a.x, b.x)
  const y1 = Math.min(a.y, b.y)
  const y2 = Math.max(a.y, b.y)
  return x1 < r.x + r.w && r.x < x2 && y1 < r.y + r.h && r.y < y2
}

/** Liang–Barsky: does an ARBITRARY segment cross the rect's interior?
 *  (dagre polylines are diagonal — the axis-aligned check above is not
 *  enough to validate them). */
export function segmentCrossesRect(a: Pt, b: Pt, r: Rect): boolean {
  let t0 = 0
  let t1 = 1
  const dx = b.x - a.x
  const dy = b.y - a.y
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q > 0 // parallel on the border = no crossing (open interior)
    const t = q / p
    if (p < 0) {
      if (t > t1) return false
      if (t > t0) t0 = t
    } else {
      if (t < t0) return false
      if (t < t1) t1 = t
    }
    return true
  }
  if (
    clip(-dx, a.x - r.x) &&
    clip(dx, r.x + r.w - a.x) &&
    clip(-dy, a.y - r.y) &&
    clip(dy, r.y + r.h - a.y)
  ) {
    return t1 > t0
  }
  return false
}

/** Does a polyline pass through any of the rects (shrunk by `tolerance` so
 *  boundary-anchored endpoints don't count)? */
export function polylineHitsRect(pts: readonly Pt[], rects: readonly Rect[], tolerance = 2): boolean {
  for (const r of rects) {
    const inner: Rect = {
      x: r.x + tolerance,
      y: r.y + tolerance,
      w: r.w - 2 * tolerance,
      h: r.h - 2 * tolerance,
    }
    if (inner.w <= 0 || inner.h <= 0) continue
    for (let i = 0; i < pts.length - 1; i++) {
      if (segmentCrossesRect(pts[i]!, pts[i + 1]!, inner)) return true
    }
  }
  return false
}

// ─── Anchor selection ───────────────────────────────────────────────────────

type Side = 'N' | 'S' | 'E' | 'W'

const SIDE_DIR: Record<Side, Pt> = {
  N: { x: 0, y: -1 },
  S: { x: 0, y: 1 },
  E: { x: 1, y: 0 },
  W: { x: -1, y: 0 },
}

function anchorOn(r: Rect, side: Side): Pt {
  switch (side) {
    case 'N':
      return { x: cx(r), y: r.y }
    case 'S':
      return { x: cx(r), y: r.y + r.h }
    case 'E':
      return { x: r.x + r.w, y: cy(r) }
    case 'W':
      return { x: r.x, y: cy(r) }
  }
}

// ─── The router ─────────────────────────────────────────────────────────────

/**
 * Route from `source` to `target` (canvas coords). `obstacles` are card
 * rects that the path must not pass through — the caller excludes any rect
 * belonging to (or inside) the endpoints. `softBoxes` are expanded-box
 * rects containing neither endpoint; traveling inside them costs extra.
 * Returns a polyline INCLUDING the boundary anchor points.
 */
export function routeCross(
  source: Rect,
  target: Rect,
  obstacles: readonly Rect[],
  softBoxes: readonly Rect[] = [],
): Pt[] {
  const dx = cx(target) - cx(source)
  const dy = cy(target) - cy(source)
  // Prefer the axis with an actual clear gap between the rects (the rank
  // gap in dagre containers, the box gutter for siblings); fall back to the
  // dominant center delta when the rects overlap on both axes.
  const vGap = Math.max(target.y - (source.y + source.h), source.y - (target.y + target.h))
  const hGap = Math.max(target.x - (source.x + source.w), source.x - (target.x + target.w))
  let horizontal: boolean
  if (vGap >= 2 * MARGIN && vGap >= hGap) horizontal = false
  else if (hGap >= 2 * MARGIN) horizontal = true
  else horizontal = Math.abs(dx) >= Math.abs(dy)
  const exitSide: Side = horizontal ? (dx >= 0 ? 'E' : 'W') : (dy >= 0 ? 'S' : 'N')
  const entrySide: Side = horizontal ? (dx >= 0 ? 'W' : 'E') : (dy >= 0 ? 'N' : 'S')

  const exit = anchorOn(source, exitSide)
  const entry = anchorOn(target, entrySide)
  const exitDir = SIDE_DIR[exitSide]
  const entryDir = SIDE_DIR[entrySide]
  const start: Pt = { x: exit.x + exitDir.x * MARGIN, y: exit.y + exitDir.y * MARGIN }
  // Stub just OUTSIDE the target, against the entry direction.
  const goal: Pt = { x: entry.x - entryDir.x * MARGIN, y: entry.y - entryDir.y * MARGIN }

  // Restrict the world to obstacles near the route's bounding box; ignore
  // anything overlapping the endpoints themselves (their own cards/headers).
  const bbox: Rect = inflate(
    {
      x: Math.min(start.x, goal.x),
      y: Math.min(start.y, goal.y),
      w: Math.abs(goal.x - start.x),
      h: Math.abs(goal.y - start.y),
    },
    SEARCH_SLACK,
  )
  const world = obstacles.filter(
    (o) => rectsIntersect(o, bbox) && !rectsIntersect(o, source) && !rectsIntersect(o, target),
  )

  // Dagre packs nodes 18px apart — tighter than MARGIN+inflation — so a
  // stub can start inside an inflated neighbor. Retry with progressively
  // thinner inflation before surrendering to the obstacle-blind elbow.
  for (const inf of [BLOCK_INFLATE, 4, 1]) {
    const blockers = world.map((o) => inflate(o, inf))
    const path = aStar(start, goal, exitDir, blockers, softBoxes)
    if (path) return simplify([exit, ...path, entry])
  }
  return simplify([exit, ...fallbackRoute(start, goal, horizontal), entry])
}

/** Mid-channel elbow when the search fails — still orthogonal. */
function fallbackRoute(start: Pt, goal: Pt, horizontal: boolean): Pt[] {
  if (horizontal) {
    const mid = (start.x + goal.x) / 2
    return [start, { x: mid, y: start.y }, { x: mid, y: goal.y }, goal]
  }
  const mid = (start.y + goal.y) / 2
  return [start, { x: start.x, y: mid }, { x: goal.x, y: mid }, goal]
}

// ─── A* over the obstacle-induced sparse grid ───────────────────────────────

function uniqSorted(vals: number[]): number[] {
  vals.sort((a, b) => a - b)
  const out: number[] = []
  for (const v of vals) {
    if (out.length === 0 || Math.abs(v - out[out.length - 1]!) > 0.5) out.push(v)
  }
  return out
}

function aStar(
  start: Pt,
  goal: Pt,
  startDir: Pt,
  blockers: readonly Rect[],
  softBoxes: readonly Rect[],
): Pt[] | null {
  const xs = uniqSorted([
    start.x,
    goal.x,
    (start.x + goal.x) / 2,
    ...blockers.flatMap((o) => [o.x, o.x + o.w]),
  ])
  const ys = uniqSorted([
    start.y,
    goal.y,
    (start.y + goal.y) / 2,
    ...blockers.flatMap((o) => [o.y, o.y + o.h]),
  ])
  const nx = xs.length
  const ny = ys.length
  if (nx * ny > 20000) return null // degenerate worlds: take the fallback

  const xi = (v: number): number => xs.findIndex((x) => Math.abs(x - v) <= 0.5)
  const si = xi(start.x)
  const sj = ys.findIndex((y) => Math.abs(y - start.y) <= 0.5)
  const gi = xi(goal.x)
  const gj = ys.findIndex((y) => Math.abs(y - goal.y) <= 0.5)
  if (si < 0 || sj < 0 || gi < 0 || gj < 0) return null

  // Strict interior — sitting exactly on an inflated boundary is legal.
  const inside = (p: Pt): boolean =>
    blockers.some((o) => p.x > o.x && p.x < o.x + o.w && p.y > o.y && p.y < o.y + o.h)
  if (inside(start) || inside(goal)) return null

  const blocked = (a: Pt, b: Pt): boolean =>
    blockers.some((o) => segmentIntersectsRect(a, b, o))

  const segCost = (a: Pt, b: Pt): number => {
    const len = Math.abs(a.x - b.x) + Math.abs(a.y - b.y)
    const mid: Pt = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
    let factor = 1
    for (const box of softBoxes) if (rectContains(box, mid)) factor += FOREIGN_BOX_FACTOR
    return len * factor
  }

  // State: grid point × arrival direction (4 = none yet).
  const DIRS: Pt[] = [
    { x: 1, y: 0 },
    { x: -1, y: 0 },
    { x: 0, y: 1 },
    { x: 0, y: -1 },
  ]
  const startDirIdx = DIRS.findIndex((d) => d.x === startDir.x && d.y === startDir.y)
  const stateId = (i: number, j: number, d: number): number => (i * ny + j) * 5 + d
  const gScore = new Map<number, number>()
  const cameFrom = new Map<number, number>()
  const h = (i: number, j: number): number =>
    Math.abs(xs[i]! - goal.x) + Math.abs(ys[j]! - goal.y)

  // Tiny binary heap of [f, stateId, i, j, d].
  type HeapEntry = [number, number, number, number, number]
  const heap: HeapEntry[] = []
  const push = (e: HeapEntry): void => {
    heap.push(e)
    let i = heap.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (heap[p]![0] <= heap[i]![0]) break
      ;[heap[p], heap[i]] = [heap[i]!, heap[p]!]
      i = p
    }
  }
  const pop = (): HeapEntry | undefined => {
    if (heap.length === 0) return undefined
    const top = heap[0]!
    const last = heap.pop()!
    if (heap.length > 0) {
      heap[0] = last
      let i = 0
      for (;;) {
        const l = 2 * i + 1
        const r = l + 1
        let m = i
        if (l < heap.length && heap[l]![0] < heap[m]![0]) m = l
        if (r < heap.length && heap[r]![0] < heap[m]![0]) m = r
        if (m === i) break
        ;[heap[m], heap[i]] = [heap[i]!, heap[m]!]
        i = m
      }
    }
    return top
  }

  const s0 = stateId(si, sj, startDirIdx < 0 ? 4 : startDirIdx)
  gScore.set(s0, 0)
  push([h(si, sj), s0, si, sj, startDirIdx < 0 ? 4 : startDirIdx])

  let goalState = -1
  let guard = 0
  while (heap.length > 0 && guard++ < 200000) {
    const [, sid, i, j, d] = pop()!
    if (i === gi && j === gj) {
      goalState = sid
      break
    }
    const g = gScore.get(sid)!
    for (let nd = 0; nd < 4; nd++) {
      const dir = DIRS[nd]!
      const ni = i + dir.x
      const nj = j + dir.y
      if (ni < 0 || ni >= nx || nj < 0 || nj >= ny) continue
      const a: Pt = { x: xs[i]!, y: ys[j]! }
      const b: Pt = { x: xs[ni]!, y: ys[nj]! }
      if (blocked(a, b)) continue
      const turn = d !== 4 && d !== nd ? BEND_COST : 0
      const ng = g + segCost(a, b) + turn
      const nsid = stateId(ni, nj, nd)
      const prev = gScore.get(nsid)
      if (prev !== undefined && prev <= ng) continue
      gScore.set(nsid, ng)
      cameFrom.set(nsid, sid)
      push([ng + h(ni, nj), nsid, ni, nj, nd])
    }
  }
  if (goalState < 0) return null

  const pts: Pt[] = []
  let cur: number | undefined = goalState
  while (cur !== undefined) {
    const cell = Math.floor(cur / 5)
    const i = Math.floor(cell / ny)
    const j = cell % ny
    pts.push({ x: xs[i]!, y: ys[j]! })
    cur = cameFrom.get(cur)
  }
  pts.reverse()
  return pts
}

/** Plain facing-sides cubic bezier between two rects — the overlay-mode
 *  default for dep edges when a layout provides no explicit route. */
export function bezierRoute(s: Rect, t: Rect): string {
  const sc = { x: cx(s), y: cy(s) }
  const tc = { x: cx(t), y: cy(t) }
  const dx = tc.x - sc.x
  const dy = tc.y - sc.y
  if (Math.abs(dx) >= Math.abs(dy)) {
    const sgn = dx >= 0 ? 1 : -1
    const x1 = sc.x + (sgn * s.w) / 2
    const x2 = tc.x - (sgn * t.w) / 2
    const o = Math.min(Math.max(Math.abs(x2 - x1) / 2, 32), 180) * sgn
    return `M ${x1} ${sc.y} C ${x1 + o} ${sc.y}, ${x2 - o} ${tc.y}, ${x2} ${tc.y}`
  }
  const sgn = dy >= 0 ? 1 : -1
  const y1 = sc.y + (sgn * s.h) / 2
  const y2 = tc.y - (sgn * t.h) / 2
  const o = Math.min(Math.max(Math.abs(y2 - y1) / 2, 32), 180) * sgn
  return `M ${sc.x} ${y1} C ${sc.x} ${y1 + o}, ${tc.x} ${y2 - o}, ${tc.x} ${y2}`
}

// ─── Path rendering ─────────────────────────────────────────────────────────

/** Drop repeated and collinear points (works for any polyline). */
export function simplify(pts: readonly Pt[]): Pt[] {
  const out: Pt[] = []
  for (const p of pts) {
    const last = out[out.length - 1]
    if (last && Math.abs(last.x - p.x) < 0.01 && Math.abs(last.y - p.y) < 0.01) continue
    out.push({ x: p.x, y: p.y })
  }
  for (let i = out.length - 2; i >= 1; i--) {
    const a = out[i - 1]!
    const b = out[i]!
    const c = out[i + 1]!
    const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
    const dot = (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y)
    if (Math.abs(cross) < 0.01 && dot >= 0) out.splice(i, 1)
  }
  return out
}

const fmt = (v: number): string => (Math.round(v * 100) / 100).toString()

/**
 * SVG path through a polyline with rounded corners (quadratic arcs at each
 * interior vertex) — the mermaid-flowchart edge look. Works for dagre's
 * non-axis-aligned points too.
 */
export function roundedPath(points: readonly Pt[], radius = 8): string {
  const pts = simplify(points)
  if (pts.length === 0) return ''
  if (pts.length === 1) return `M ${fmt(pts[0]!.x)} ${fmt(pts[0]!.y)}`
  let d = `M ${fmt(pts[0]!.x)} ${fmt(pts[0]!.y)}`
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1]!
    const p = pts[i]!
    const next = pts[i + 1]!
    const inLen = Math.hypot(p.x - prev.x, p.y - prev.y)
    const outLen = Math.hypot(next.x - p.x, next.y - p.y)
    const r = Math.min(radius, inLen / 2, outLen / 2)
    if (r < 0.5 || inLen < 0.01 || outLen < 0.01) {
      d += ` L ${fmt(p.x)} ${fmt(p.y)}`
      continue
    }
    const a: Pt = {
      x: p.x - ((p.x - prev.x) / inLen) * r,
      y: p.y - ((p.y - prev.y) / inLen) * r,
    }
    const b: Pt = {
      x: p.x + ((next.x - p.x) / outLen) * r,
      y: p.y + ((next.y - p.y) / outLen) * r,
    }
    d += ` L ${fmt(a.x)} ${fmt(a.y)} Q ${fmt(p.x)} ${fmt(p.y)} ${fmt(b.x)} ${fmt(b.y)}`
  }
  const last = pts[pts.length - 1]!
  d += ` L ${fmt(last.x)} ${fmt(last.y)}`
  return d
}
