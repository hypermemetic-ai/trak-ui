// Unit tests for the pure DAG logic: tree indexing, expansion-driven
// visibility, archived pruning, edge resolution/blocking, neighborhoods,
// ancestry chains — plus the dagre/grid layout engine and the cross-box
// edge router. Run with `bun test`.

import { describe, expect, test } from 'bun:test'
import {
  buildIndex,
  childCount,
  renderableChildren,
  visibleIds,
  isExpandable,
  pruneOpen,
  visibleEdges,
  neighborhood,
  incidentEdgeKeys,
  chainOf,
  statusClass,
  isMachineRequested,
  type DagNode,
  type DagEdge,
} from '../src/core/dag'
import {
  computeLayout,
  packLayout,
  estimateCardSize,
  BOX_PAD,
  type Size,
  type Rect,
  type Pt,
} from '../src/core/layout'
import {
  routeCross,
  roundedPath,
  simplify,
  segmentIntersectsRect,
  segmentCrossesRect,
  polylineHitsRect,
} from '../src/core/route'

let seq = 0
function node(partial: Partial<DagNode> & { id: string }): DagNode {
  seq += 1
  return {
    title: partial.id,
    status: 'pending',
    parentId: null,
    body: null,
    meta: {},
    owner: 'ben',
    createdAt: `2026-06-09T00:00:${String(seq).padStart(2, '0')}Z`,
    updatedAt: '2026-06-09T00:00:00Z',
    ...partial,
  }
}

// Fixture: root -> (a, b, arch) ; a -> (a1, a2) ; a1 -> (a1x) ; b -> (b1)
// arch is archived and has a child archChild.
const ROOT = 'root'
const fixture = (): DagNode[] => [
  node({ id: ROOT, title: 'Workload' }),
  node({ id: 'a', parentId: ROOT }),
  node({ id: 'b', parentId: ROOT }),
  node({ id: 'arch', parentId: ROOT, status: 'archived' }),
  node({ id: 'a1', parentId: 'a' }),
  node({ id: 'a2', parentId: 'a', status: 'done' }),
  node({ id: 'a1x', parentId: 'a1' }),
  node({ id: 'b1', parentId: 'b' }),
  node({ id: 'archChild', parentId: 'arch' }),
]

describe('buildIndex', () => {
  test('children are grouped by parent and sorted by createdAt', () => {
    const idx = buildIndex(fixture(), ROOT)
    expect(idx.childrenOf.get(ROOT)!.map((n) => n.id)).toEqual(['a', 'b', 'arch'])
    expect(childCount(idx, 'a')).toBe(2)
    expect(childCount(idx, 'a1x')).toBe(0)
  })

  test('nodes with unknown parents are dropped from the child map', () => {
    const nodes = [...fixture(), node({ id: 'stray', parentId: 'not-loaded' })]
    const idx = buildIndex(nodes, ROOT)
    expect(idx.byId.has('stray')).toBe(true)
    const allChildren = [...idx.childrenOf.values()].flat().map((n) => n.id)
    expect(allChildren).not.toContain('stray')
  })
})

describe('visibility', () => {
  test('nothing open: only the root children render; archived hidden', () => {
    const idx = buildIndex(fixture(), ROOT)
    expect([...visibleIds(idx, new Set(), false)].sort()).toEqual(['a', 'b'])
  })

  test('showArchived reveals archived nodes AND their subtrees on expand', () => {
    const idx = buildIndex(fixture(), ROOT)
    expect([...visibleIds(idx, new Set(), true)].sort()).toEqual(['a', 'arch', 'b'])
    expect([...visibleIds(idx, new Set(['arch']), true)].sort()).toEqual([
      'a',
      'arch',
      'archChild',
      'b',
    ])
    // Hidden: opening an archived node does nothing when the filter is off.
    expect([...visibleIds(idx, new Set(['arch']), false)].sort()).toEqual(['a', 'b'])
  })

  test('expansion is recursive — boxes within boxes', () => {
    const idx = buildIndex(fixture(), ROOT)
    expect([...visibleIds(idx, new Set(['a']), false)].sort()).toEqual([
      'a',
      'a1',
      'a2',
      'b',
    ])
    expect([...visibleIds(idx, new Set(['a', 'a1']), false)].sort()).toEqual([
      'a',
      'a1',
      'a1x',
      'a2',
      'b',
    ])
    // a1 open but its parent a closed -> a1's children stay hidden.
    expect([...visibleIds(idx, new Set(['a1']), false)].sort()).toEqual(['a', 'b'])
  })

  test('isExpandable respects the archived filter', () => {
    const idx = buildIndex(fixture(), ROOT)
    expect(isExpandable(idx, 'a', false)).toBe(true)
    expect(isExpandable(idx, 'a2', false)).toBe(false)
    // arch's only child is itself renderable when archived nodes show.
    expect(renderableChildren(idx, 'arch', true).map((n) => n.id)).toEqual(['archChild'])
  })

  test('pruneOpen drops unreachable/leaf ids but preserves order', () => {
    const idx = buildIndex(fixture(), ROOT)
    expect(pruneOpen(idx, ['a', 'a1', 'gone', 'b1'], false)).toEqual(['a', 'a1'])
    // b1 is visible only when b is open; b1 is a leaf so it still prunes.
    expect(pruneOpen(idx, ['b', 'b1'], false)).toEqual(['b'])
    // arch prunes when hidden, survives when shown.
    expect(pruneOpen(idx, ['arch'], false)).toEqual([])
    expect(pruneOpen(idx, ['arch'], true)).toEqual(['arch'])
  })
})

describe('edges', () => {
  // a1 depends_on b1 (b1 upstream, pending -> blocking)
  // a2 depends_on b  (b upstream)
  // b  depends_on a2 (a2 upstream, done -> satisfied)
  const edges: DagEdge[] = [
    { fromId: 'a1', toId: 'b1', kind: 'depends_on' },
    { fromId: 'a2', toId: 'b', kind: 'depends_on' },
    { fromId: 'b', toId: 'a2', kind: 'depends_on' },
    { fromId: 'a', toId: 'b', kind: 'relates_to' }, // not rendered
  ]

  test('only depends_on edges between visible endpoints render', () => {
    const idx = buildIndex(fixture(), ROOT)
    const vis = visibleIds(idx, new Set(['a']), false) // a, a1, a2, b — b1 hidden
    const out = visibleEdges(idx, edges, vis)
    expect(out.map((e) => e.key).sort()).toEqual(['a2->b', 'b->a2'])
  })

  test('cross-box edge appears once both subtrees are expanded', () => {
    const idx = buildIndex(fixture(), ROOT)
    const vis = visibleIds(idx, new Set(['a', 'b']), false)
    const out = visibleEdges(idx, edges, vis)
    const cross = out.find((e) => e.key === 'b1->a1')
    expect(cross).toBeDefined()
    expect(cross!.upstreamId).toBe('b1')
    expect(cross!.downstreamId).toBe('a1')
  })

  test('blocking iff the upstream is not done', () => {
    const idx = buildIndex(fixture(), ROOT)
    const vis = visibleIds(idx, new Set(['a', 'b']), false)
    const out = new Map(visibleEdges(idx, edges, vis).map((e) => [e.key, e]))
    expect(out.get('b1->a1')!.blocking).toBe(true) // b1 pending
    expect(out.get('b->a2')!.blocking).toBe(true) // b pending
    expect(out.get('a2->b')!.blocking).toBe(false) // a2 done
  })

  test('neighborhood and incident edges drive hover highlighting', () => {
    const idx = buildIndex(fixture(), ROOT)
    const vis = visibleIds(idx, new Set(['a', 'b']), false)
    const out = visibleEdges(idx, edges, vis)
    expect([...neighborhood(out, 'a2')].sort()).toEqual(['a2', 'b'])
    expect([...neighborhood(out, 'a1')].sort()).toEqual(['a1', 'b1'])
    expect([...incidentEdgeKeys(out, 'b')].sort()).toEqual(['a2->b', 'b->a2'])
  })
})

describe('ancestry', () => {
  test('chainOf is root-first, includes self, excludes the Workload root', () => {
    const idx = buildIndex(fixture(), ROOT)
    expect(chainOf(idx, 'a1x').map((n) => n.id)).toEqual(['a', 'a1', 'a1x'])
    expect(chainOf(idx, 'a').map((n) => n.id)).toEqual(['a'])
    expect(chainOf(idx, 'nope')).toEqual([])
  })
})

// ─── Layout engine ──────────────────────────────────────────────────────────

const SIZES: ReadonlyMap<string, Size> = new Map()
const dep = (down: string, up: string): DagEdge => ({ fromId: down, toId: up, kind: 'depends_on' })

const rectsOverlap = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

describe('layout: dagre rank assignment', () => {
  // root -> (x, y, z); y depends_on x. One dep edge => dagre, not grid.
  const nodes = [
    node({ id: ROOT, title: 'Workload' }),
    node({ id: 'x', parentId: ROOT }),
    node({ id: 'y', parentId: ROOT }),
    node({ id: 'z', parentId: ROOT }),
  ]

  test('dependencies rank above dependents (TB)', () => {
    const idx = buildIndex(nodes, ROOT)
    const lay = computeLayout(idx, new Set(), false, [dep('y', 'x')], SIZES)
    const x = lay.nodes.get('x')!.abs
    const y = lay.nodes.get('y')!.abs
    expect(y.y).toBeGreaterThan(x.y + x.h) // downstream strictly below upstream
    // The unconnected sibling is still placed by dagre, no overlap.
    const z = lay.nodes.get('z')!.abs
    expect(rectsOverlap(z, x)).toBe(false)
    expect(rectsOverlap(z, y)).toBe(false)
  })

  test('intra-container edge routes start/end on node boundaries', () => {
    const idx = buildIndex(nodes, ROOT)
    const lay = computeLayout(idx, new Set(), false, [dep('y', 'x')], SIZES)
    const route = lay.routes.get('x->y')!
    expect(route.length).toBeGreaterThanOrEqual(2)
    const x = lay.nodes.get('x')!.abs
    const y = lay.nodes.get('y')!.abs
    const first = route[0]!
    const last = route[route.length - 1]!
    expect(Math.abs(first.y - (x.y + x.h))).toBeLessThan(1.5) // leaves x's bottom
    expect(Math.abs(last.y - y.y)).toBeLessThan(1.5) // arrives at y's top
  })

  test('dependency cycles do not crash the layout', () => {
    const idx = buildIndex(nodes, ROOT)
    const lay = computeLayout(idx, new Set(), false, [dep('y', 'x'), dep('x', 'y')], SIZES)
    expect(lay.nodes.size).toBe(3)
  })
})

describe('layout: floating pack fallback', () => {
  test('zero internal dep edges => floating pack, not one endless row', () => {
    const many = [node({ id: ROOT, title: 'Workload' })]
    for (let i = 0; i < 20; i++) many.push(node({ id: `n${i}`, parentId: ROOT }))
    const idx = buildIndex(many, ROOT)
    const lay = computeLayout(idx, new Set(), false, [], SIZES)
    const tops = new Set([...lay.nodes.values()].map((p) => p.abs.y))
    expect(tops.size).toBeGreaterThan(1) // wrapped into multiple rows
    // Substantially narrower than a single 20-card row.
    const singleRow = 20 * (estimateCardSize('n0').w + 14)
    expect(lay.rootSize.w).toBeLessThan(singleRow / 2)
    expect(lay.routes.size).toBe(0)
  })

  test('an edge elsewhere in the tree does not break a container fallback', () => {
    // root children have no edges among themselves; a deep pair does.
    const nodes = [
      node({ id: ROOT, title: 'Workload' }),
      node({ id: 'p', parentId: ROOT }),
      node({ id: 'q', parentId: ROOT }),
      node({ id: 'p1', parentId: 'p' }),
      node({ id: 'p2', parentId: 'p' }),
    ]
    const idx = buildIndex(nodes, ROOT)
    const lay = computeLayout(idx, new Set(['p']), false, [dep('p2', 'p1')], SIZES)
    // Root container: grid (no routes between p and q)…
    expect(lay.routes.has('p->q')).toBe(false)
    expect(lay.routes.has('q->p')).toBe(false)
    // …but p's interior is dagre-ranked with a route.
    expect(lay.routes.has('p1->p2')).toBe(true)
    const p1 = lay.nodes.get('p1')!.abs
    const p2 = lay.nodes.get('p2')!.abs
    expect(p2.y).toBeGreaterThan(p1.y + p1.h)
  })

  test('packLayout wraps, never overlaps, and reports the enclosing size', () => {
    const items = Array.from({ length: 9 }, (_, i) => ({
      id: `g${i}`,
      size: { w: 100, h: 30 },
    }))
    const { pos, size } = packLayout(items, 10)
    expect(pos.size).toBe(9)
    const rows = new Set([...pos.values()].map((r) => r.y))
    expect(rows.size).toBeGreaterThan(1)
    for (const r of pos.values()) {
      expect(r.x + r.w).toBeLessThanOrEqual(size.w)
      expect(r.y + r.h).toBeLessThanOrEqual(size.h)
    }
    // No two cells overlap.
    const all = [...pos.values()]
    for (let i = 0; i < all.length; i++)
      for (let j = i + 1; j < all.length; j++) expect(rectsOverlap(all[i]!, all[j]!)).toBe(false)
  })

  test('cards float into the pocket beside a tall box (no fixed rows)', () => {
    const items = [
      { id: 'tall', size: { w: 220, h: 320 } },
      ...Array.from({ length: 6 }, (_, i) => ({ id: `c${i}`, size: { w: 150, h: 35 } })),
    ]
    const { pos, size } = packLayout(items, 10, 600)
    const tall = pos.get('tall')!
    expect(tall.x).toBe(0)
    expect(tall.y).toBe(0)
    // At least one card floats BESIDE the tall box, not in a band below it.
    const beside = [...pos.entries()].filter(
      ([id, r]) => id !== 'tall' && r.y < tall.h && r.x >= tall.w,
    )
    expect(beside.length).toBeGreaterThan(0)
    expect(size.w).toBeLessThanOrEqual(600)
    const all = [...pos.values()]
    for (let i = 0; i < all.length; i++)
      for (let j = i + 1; j < all.length; j++) expect(rectsOverlap(all[i]!, all[j]!)).toBe(false)
  })
})

describe('layout: viewport budget + floating loose nodes', () => {
  test('packs wrap inside maxWidth so nodes stay on screen', () => {
    const many = [node({ id: ROOT, title: 'Workload' })]
    for (let i = 0; i < 12; i++) many.push(node({ id: `n${i}`, parentId: ROOT }))
    const idx = buildIndex(many, ROOT)
    const lay = computeLayout(idx, new Set(), false, [], SIZES, 800)
    expect(lay.rootSize.w).toBeLessThanOrEqual(800)
    for (const p of lay.nodes.values()) {
      expect(p.abs.x + p.abs.w).toBeLessThanOrEqual(800)
    }
  })

  test('unconnected children float around the dagre graph', () => {
    // x -> y connected; 10 loose siblings must NOT form an endless rank row.
    const many = [
      node({ id: ROOT, title: 'Workload' }),
      node({ id: 'x', parentId: ROOT }),
      node({ id: 'y', parentId: ROOT }),
    ]
    for (let i = 0; i < 10; i++) many.push(node({ id: `loose${i}`, parentId: ROOT }))
    const idx = buildIndex(many, ROOT)
    const lay = computeLayout(idx, new Set(), false, [dep('y', 'x')], SIZES, 900)
    expect(lay.rootSize.w).toBeLessThanOrEqual(900)
    // The graph block keeps the origin; loose cards float into the pocket
    // BESIDE it (at least one shares vertical space with the ranked pair)
    // and never overlap it.
    const graphNodes = [lay.nodes.get('x')!.abs, lay.nodes.get('y')!.abs]
    const graphBottom = Math.max(...graphNodes.map((r) => r.y + r.h))
    const looseRects = Array.from({ length: 10 }, (_, i) => lay.nodes.get(`loose${i}`)!.abs)
    expect(looseRects.some((r) => r.y < graphBottom)).toBe(true)
    for (const r of looseRects) {
      for (const g of graphNodes) expect(rectsOverlap(r, g)).toBe(false)
    }
    // The ranked pair still has its dagre route.
    expect(lay.routes.has('x->y')).toBe(true)
  })
})

describe('layout: bottom-up box sizing', () => {
  const nodes = [
    node({ id: ROOT, title: 'Workload' }),
    node({ id: 'p', parentId: ROOT }),
    node({ id: 'q', parentId: ROOT }),
    node({ id: 'p1', parentId: 'p' }),
    node({ id: 'p2', parentId: 'p' }),
    node({ id: 'p1a', parentId: 'p1' }),
  ]

  test('an open box is sized to enclose its laid-out children (+header/pad)', () => {
    const idx = buildIndex(nodes, ROOT)
    const lay = computeLayout(idx, new Set(['p']), false, [dep('p2', 'p1')], SIZES)
    const p = lay.nodes.get('p')!
    expect(p.expanded).toBe(true)
    expect(p.headerH).toBeGreaterThan(0)
    const card = estimateCardSize('p')
    expect(p.abs.h).toBeGreaterThan(card.h * 2) // grew beyond a card
    // Children abs rects sit inside the box's content area.
    for (const id of ['p1', 'p2']) {
      const c = lay.nodes.get(id)!.abs
      expect(c.x).toBeGreaterThanOrEqual(p.abs.x + BOX_PAD - 0.01)
      expect(c.y).toBeGreaterThanOrEqual(p.abs.y + p.headerH + BOX_PAD - 0.01)
      expect(c.x + c.w).toBeLessThanOrEqual(p.abs.x + p.abs.w + 0.01)
      expect(c.y + c.h).toBeLessThanOrEqual(p.abs.y + p.abs.h + 0.01)
    }
    // The sibling q does not overlap the grown box.
    expect(rectsOverlap(lay.nodes.get('q')!.abs, p.abs)).toBe(false)
  })

  test('recursive: a nested open box propagates its size upward', () => {
    const idx = buildIndex(nodes, ROOT)
    const flat = computeLayout(idx, new Set(['p']), false, [], SIZES)
    const deepLay = computeLayout(idx, new Set(['p', 'p1']), false, [], SIZES)
    const pFlat = flat.nodes.get('p')!.abs
    const pDeep = deepLay.nodes.get('p')!.abs
    expect(pDeep.h).toBeGreaterThan(pFlat.h) // p grew to hold the open p1 box
    const p1 = deepLay.nodes.get('p1')!
    const p1a = deepLay.nodes.get('p1a')!.abs
    expect(p1.expanded).toBe(true)
    // Grandchild inside the nested box, nested box inside p.
    expect(p1a.y).toBeGreaterThanOrEqual(p1.abs.y + p1.headerH)
    expect(p1a.y + p1a.h).toBeLessThanOrEqual(p1.abs.y + p1.abs.h + 0.01)
    expect(p1.abs.y + p1.abs.h).toBeLessThanOrEqual(pDeep.y + pDeep.h + 0.01)
  })

  test('measured sizes override estimates and reflow the container', () => {
    const idx = buildIndex(nodes, ROOT)
    const sized = new Map<string, Size>([['card:q', { w: 333, h: 77 }]])
    const lay = computeLayout(idx, new Set(), false, [], sized)
    const q = lay.nodes.get('q')!.abs
    expect(q.w).toBe(333)
    expect(q.h).toBe(77)
  })
})

// ─── Cross-box router ───────────────────────────────────────────────────────

describe('routeCross', () => {
  const src: Rect = { x: 0, y: 0, w: 120, h: 36 }
  const dst: Rect = { x: 420, y: 320, w: 120, h: 36 }

  const pathAvoids = (pts: Pt[], obstacle: Rect): boolean => {
    for (let i = 0; i < pts.length - 1; i++) {
      // Shrink by 2px: layout coords vs DOM drift tolerance.
      const inner: Rect = {
        x: obstacle.x + 2,
        y: obstacle.y + 2,
        w: obstacle.w - 4,
        h: obstacle.h - 4,
      }
      if (segmentIntersectsRect(pts[i]!, pts[i + 1]!, inner)) return false
    }
    return true
  }

  test('exits the facing side and enters the facing side', () => {
    const pts = routeCross(src, dst, [])
    const first = pts[0]!
    const last = pts[pts.length - 1]!
    // |dy| > |dx| here? dx=420, dy=320 -> horizontal dominant: exit E, enter W.
    expect(first.x).toBe(src.x + src.w)
    expect(first.y).toBe(src.y + src.h / 2)
    expect(last.x).toBe(dst.x)
    expect(last.y).toBe(dst.y + dst.h / 2)
  })

  test('routes around a card sitting on the direct corridor', () => {
    // A card squarely blocking the straight elbow between the endpoints.
    const wall: Rect = { x: 180, y: -40, w: 80, h: 420 }
    const pts = routeCross(src, dst, [wall])
    expect(pts.length).toBeGreaterThanOrEqual(3)
    expect(pathAvoids(pts, wall)).toBe(true)
  })

  test('routes around multiple obstacles', () => {
    const walls: Rect[] = [
      { x: 160, y: -60, w: 60, h: 260 },
      { x: 300, y: 120, w: 60, h: 320 },
    ]
    const pts = routeCross(src, dst, walls)
    for (const w of walls) expect(pathAvoids(pts, w)).toBe(true)
  })

  test('falls back to an orthogonal elbow when fully boxed in', () => {
    // Obstacles swallowing the start stub: route still returns a polyline.
    const cage: Rect[] = [{ x: 110, y: -50, w: 60, h: 140 }]
    const pts = routeCross(src, dst, cage)
    expect(pts.length).toBeGreaterThanOrEqual(2)
  })
})

describe('segment/polyline vs rect (dagre route validation)', () => {
  const r: Rect = { x: 100, y: 100, w: 60, h: 30 }

  test('diagonal segment through the rect is detected', () => {
    expect(segmentCrossesRect({ x: 0, y: 0 }, { x: 300, y: 250 }, r)).toBe(true)
  })

  test('segment missing the rect is not', () => {
    expect(segmentCrossesRect({ x: 0, y: 0 }, { x: 300, y: 20 }, r)).toBe(false)
    expect(segmentCrossesRect({ x: 0, y: 200 }, { x: 80, y: 300 }, r)).toBe(false)
  })

  test('segment grazing the border does not count (open interior)', () => {
    expect(segmentCrossesRect({ x: 0, y: 100 }, { x: 300, y: 100 }, r)).toBe(false)
  })

  test('polylineHitsRect honors the shrink tolerance for boundary anchors', () => {
    const pts: Pt[] = [
      { x: 130, y: 130 }, // ends ON the rect bottom border
      { x: 130, y: 300 },
    ]
    expect(polylineHitsRect(pts, [r])).toBe(false)
    const through: Pt[] = [
      { x: 0, y: 115 },
      { x: 300, y: 115 },
    ]
    expect(polylineHitsRect(through, [r])).toBe(true)
  })
})

describe('path rendering helpers', () => {
  test('simplify drops repeated and collinear points', () => {
    const pts = simplify([
      { x: 0, y: 0 },
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 20, y: 0 },
      { x: 20, y: 10 },
    ])
    expect(pts).toEqual([
      { x: 0, y: 0 },
      { x: 20, y: 0 },
      { x: 20, y: 10 },
    ])
  })

  test('roundedPath emits quadratic corners between segments', () => {
    const d = roundedPath(
      [
        { x: 0, y: 0 },
        { x: 40, y: 0 },
        { x: 40, y: 40 },
      ],
      8,
    )
    expect(d.startsWith('M 0 0')).toBe(true)
    expect(d).toContain('Q 40 0')
    expect(d.endsWith('L 40 40')).toBe(true)
  })
})

describe('presentation helpers', () => {
  test('statusClass maps the five known statuses and falls back', () => {
    expect(statusClass('pending')).toBe('st-pending')
    expect(statusClass('READY')).toBe('st-ready')
    expect(statusClass('active')).toBe('st-active')
    expect(statusClass('done')).toBe('st-done')
    expect(statusClass('archived')).toBe('st-archived')
    expect(statusClass('epic')).toBe('st-other')
  })

  test('isMachineRequested accepts both wire and camelized spellings', () => {
    expect(isMachineRequested({ machine_request: true })).toBe(true)
    expect(isMachineRequested({ machineRequest: true })).toBe(true)
    expect(isMachineRequested({ machineRequest: false })).toBe(false)
    expect(isMachineRequested({})).toBe(false)
  })
})
