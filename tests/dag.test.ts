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
  depthLimitedIds,
  maxTreeDepth,
  isExpandable,
  pruneOpen,
  visibleEdges,
  neighborhood,
  incidentEdgeKeys,
  chainOf,
  ancestorsToReveal,
  statusClass,
  isMachineRequested,
  isUrgent,
  type DagNode,
  type DagEdge,
} from '../src/core/dag'
import {
  computeLayout,
  packLayout,
  estimateCardSize,
  type Size,
  type Rect,
  type Pt,
} from '../src/core/layout'
import { LAYOUT_MODES, layoutMode, type LayoutInput } from '../src/core/layouts'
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

  test('depthLimitedIds clips the fully-revealed tree to N nesting levels', () => {
    const idx = buildIndex(fixture(), ROOT)
    // Depth 1: only the root's direct children (the existing "nothing open").
    expect([...depthLimitedIds(idx, false, 1)].sort()).toEqual(['a', 'b'])
    // Depth 2: children auto-revealed one level deeper, NO open set needed.
    expect([...depthLimitedIds(idx, false, 2)].sort()).toEqual([
      'a',
      'a1',
      'a2',
      'b',
      'b1',
    ])
    // Depth 3: the whole (non-archived) tree — a1x at level 3 shows.
    expect([...depthLimitedIds(idx, false, 3)].sort()).toEqual([
      'a',
      'a1',
      'a1x',
      'a2',
      'b',
      'b1',
    ])
    // Beyond the deepest level is identical to it (nothing more to reveal).
    expect([...depthLimitedIds(idx, false, 99)].sort()).toEqual([
      ...depthLimitedIds(idx, false, 3),
    ].sort())
    // maxDepth clamps to ≥ 1.
    expect([...depthLimitedIds(idx, false, 0)].sort()).toEqual(['a', 'b'])
  })

  test('depthLimitedIds honors the archived filter', () => {
    const idx = buildIndex(fixture(), ROOT)
    expect([...depthLimitedIds(idx, true, 1)].sort()).toEqual(['a', 'arch', 'b'])
    expect([...depthLimitedIds(idx, true, 2)].sort()).toContain('archChild')
    // Filter off: the archived subtree never appears at any depth.
    expect([...depthLimitedIds(idx, false, 9)].sort()).not.toContain('archChild')
  })

  test('maxTreeDepth reports the deepest containment level', () => {
    const idx = buildIndex(fixture(), ROOT)
    expect(maxTreeDepth(idx, false)).toBe(3) // root → a → a1 → a1x
    expect(maxTreeDepth(idx, true)).toBe(3) // archChild is at level 2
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

  test('ancestorsToReveal: full chain when nothing is open, root-first', () => {
    const idx = buildIndex(fixture(), ROOT)
    expect(ancestorsToReveal(idx, new Set(), 'a1x')).toEqual(['a', 'a1'])
  })

  test('ancestorsToReveal: only the missing ancestors (additive)', () => {
    const idx = buildIndex(fixture(), ROOT)
    expect(ancestorsToReveal(idx, new Set(['a']), 'a1x')).toEqual(['a1'])
    expect(ancestorsToReveal(idx, new Set(['a', 'a1']), 'a1x')).toEqual([])
  })

  test('ancestorsToReveal: top-level nodes and unknown ids need nothing', () => {
    const idx = buildIndex(fixture(), ROOT)
    expect(ancestorsToReveal(idx, new Set(), 'a')).toEqual([])
    expect(ancestorsToReveal(idx, new Set(), 'nope')).toEqual([])
  })

  test('ancestorsToReveal never suggests the Workload root or self', () => {
    const idx = buildIndex(fixture(), ROOT)
    const out = ancestorsToReveal(idx, new Set(), 'a1x')
    expect(out).not.toContain(ROOT)
    expect(out).not.toContain('a1x')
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
    // No dep route between the unrelated roots…
    expect(lay.routes.has('p->q')).toBe(false)
    expect(lay.routes.has('q->p')).toBe(false)
    // …but the dissolved children are dagre-ranked with a route.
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

describe('layout: dissolve semantics (expanded parents)', () => {
  const nodes = [
    node({ id: ROOT, title: 'Workload' }),
    node({ id: 'p', parentId: ROOT }),
    node({ id: 'q', parentId: ROOT }),
    node({ id: 'p1', parentId: 'p' }),
    node({ id: 'p2', parentId: 'p' }),
    node({ id: 'q1', parentId: 'q' }),
  ]

  test('expanding dissolves the boundary: children join the graph below the parent', () => {
    const idx = buildIndex(nodes, ROOT)
    const lay = computeLayout(idx, new Set(['p']), false, [], SIZES)
    const p = lay.nodes.get('p')!
    expect(p.expanded).toBe(true)
    // Containment pairs are exposed for the edge layer. Both children are
    // loose here, so they chain vertically: the edge targets the chain head
    // only (p2, the tail, hangs off p1 without its own containment edge).
    expect(lay.containment).toContainEqual({ p: 'p', c: 'p1' })
    expect(lay.containment).not.toContainEqual({ p: 'p', c: 'p2' })
    // dagre routes the pair, and children rank strictly below the parent.
    expect(lay.routes.has('contain:p->p1')).toBe(true)
    for (const id of ['p1', 'p2']) {
      const c = lay.nodes.get(id)!.abs
      expect(c.y).toBeGreaterThan(p.abs.y + p.abs.h)
      expect(rectsOverlap(c, p.abs)).toBe(false)
    }
    // The unrelated sibling q floats as its own block, no overlap.
    expect(rectsOverlap(lay.nodes.get('q')!.abs, p.abs)).toBe(false)
  })

  test('a dep edge that duplicates a containment pair wins the route', () => {
    const idx = buildIndex(nodes, ROOT)
    // p1 depends_on p — same pair as the containment edge p→p1.
    const lay = computeLayout(idx, new Set(['p']), false, [dep('p1', 'p')], SIZES)
    expect(lay.routes.has('p->p1')).toBe(true)
    expect(lay.routes.has('contain:p->p1')).toBe(false)
    // The pair is still listed (the edge layer defers rendering to the dep).
    expect(lay.containment).toContainEqual({ p: 'p', c: 'p1' })
  })

  test('cross-parent deps merge components and rank globally', () => {
    const idx = buildIndex(nodes, ROOT)
    // q1 depends_on p1 while both parents are dissolved.
    const lay = computeLayout(idx, new Set(['p', 'q']), false, [dep('q1', 'p1')], SIZES)
    const p1 = lay.nodes.get('p1')!.abs
    const q1 = lay.nodes.get('q1')!.abs
    expect(lay.routes.has('p1->q1')).toBe(true) // engine-routed, not an overlay
    expect(q1.y).toBeGreaterThan(p1.y + p1.h) // ranked below its dependency
  })

  test('loose children grid via invisible chains instead of one endless row', () => {
    const many = [node({ id: ROOT, title: 'Workload' }), node({ id: 'P', parentId: ROOT })]
    for (let i = 0; i < 9; i++) many.push(node({ id: `c${i}`, parentId: 'P' }))
    const idx = buildIndex(many, ROOT)
    const lay = computeLayout(idx, new Set(['P']), false, [], SIZES)
    const parent = lay.nodes.get('P')!.abs
    const rows = new Set<number>()
    for (let i = 0; i < 9; i++) {
      const c = lay.nodes.get(`c${i}`)!.abs
      expect(c.y).toBeGreaterThan(parent.y + parent.h) // below the parent card
      rows.add(Math.round(c.y))
    }
    expect(rows.size).toBeGreaterThan(1) // ceil(sqrt(9)) = 3 columns → 3 rows
    // Much narrower than a single 9-card rank row.
    const singleRow = 9 * (estimateCardSize('c0').w + 14)
    expect(lay.rootSize.w).toBeLessThan(singleRow / 2)
  })

  test('measured sizes override estimates and reflow', () => {
    const idx = buildIndex(nodes, ROOT)
    const sized = new Map<string, Size>([['card:q', { w: 333, h: 77 }]])
    const lay = computeLayout(idx, new Set(), false, [], sized)
    const q = lay.nodes.get('q')!.abs
    expect(q.w).toBe(333)
    expect(q.h).toBe(77)
  })
})

// ─── DAG-LAB layout modes ───────────────────────────────────────────────────

describe('DAG-LAB layout modes', () => {
  // root -> (A, B, C); A open with a1..a4; deps: a2 dep a1, B dep a3.
  const fixture = (): DagNode[] => [
    node({ id: ROOT, title: 'Workload' }),
    node({ id: 'A', parentId: ROOT, title: 'A — alpha epic' }),
    node({ id: 'B', parentId: ROOT, title: 'B — beta epic', status: 'ready' }),
    node({ id: 'C', parentId: ROOT, title: 'C — gamma epic', status: 'done' }),
    node({ id: 'a1', parentId: 'A', title: 'a1 task' }),
    node({ id: 'a2', parentId: 'A', title: 'a2 task', status: 'active' }),
    node({ id: 'a3', parentId: 'A', title: 'a3 task' }),
    node({ id: 'a4', parentId: 'A', title: 'a4 loose task' }),
  ]
  const EDGES: DagEdge[] = [dep('a2', 'a1'), dep('B', 'a3')]
  const VISIBLE = ['A', 'B', 'C', 'a1', 'a2', 'a3', 'a4']

  const makeInput = (): LayoutInput => ({
    index: buildIndex(fixture(), ROOT),
    open: new Set(['A']),
    showArchived: false,
    edges: EDGES,
    sizes: new Map<string, Size>(),
    viewportW: 1200,
    viewportH: 800,
  })

  for (const mode of LAYOUT_MODES) {
    test(`${mode.id}: places every visible node with finite geometry inside the canvas`, () => {
      const lay = mode.compute(makeInput())
      expect(lay.rootSize.w).toBeGreaterThan(0)
      expect(lay.rootSize.h).toBeGreaterThan(0)
      for (const id of VISIBLE) {
        const p = lay.nodes.get(id)
        expect(p).toBeDefined()
        const r = p!.rel
        for (const v of [r.x, r.y, r.w, r.h]) {
          expect(Number.isFinite(v)).toBe(true)
        }
        expect(r.w).toBeGreaterThan(0)
        expect(r.h).toBeGreaterThan(0)
        expect(r.x).toBeGreaterThanOrEqual(-0.5)
        expect(r.y).toBeGreaterThanOrEqual(-0.5)
        expect(r.x + r.w).toBeLessThanOrEqual(lay.rootSize.w + 0.5)
        expect(r.y + r.h).toBeLessThanOrEqual(lay.rootSize.h + 0.5)
      }
    })
  }

  test('metro: upstream sits strictly left of its dependent (LR)', () => {
    const lay = layoutMode('metro').compute(makeInput())
    const a1 = lay.nodes.get('a1')!.abs
    const a2 = lay.nodes.get('a2')!.abs
    expect(a1.x + a1.w).toBeLessThanOrEqual(a2.x)
  })

  test('waves: unblocked nodes band above blocked ones; zones labeled', () => {
    const lay = layoutMode('waves').compute(makeInput())
    expect(lay.zones!.length).toBeGreaterThan(1)
    expect(lay.zones![0]!.label).toContain('wave 0')
    // a2 is blocked by a1 (pending) → strictly deeper band than a1.
    expect(lay.nodes.get('a2')!.abs.y).toBeGreaterThan(lay.nodes.get('a1')!.abs.y)
    // C depends on nothing → wave 0 like a1.
    expect(Math.round(lay.nodes.get('C')!.abs.y)).toBeLessThanOrEqual(
      Math.round(lay.nodes.get('a2')!.abs.y),
    )
  })

  test('lanes: every card sits inside its status lane zone', () => {
    const lay = layoutMode('lanes').compute(makeInput())
    const zoneFor = (label: string) => lay.zones!.find((z) => z.label === label)!
    const within = (id: string, label: string): boolean => {
      const r = lay.nodes.get(id)!.abs
      const z = zoneFor(label).rect
      return r.x >= z.x && r.x + r.w <= z.x + z.w + 0.5
    }
    expect(within('a1', 'pending')).toBe(true)
    expect(within('a2', 'active')).toBe(true)
    expect(within('B', 'ready')).toBe(true)
    expect(within('C', 'done')).toBe(true)
  })

  test('icicle: children partition exactly the parent width (fill tiles)', () => {
    const lay = layoutMode('icicle').compute(makeInput())
    const A = lay.nodes.get('A')!.rel
    expect(lay.nodes.get('A')!.fill).toBe(true)
    const kids = ['a1', 'a2', 'a3', 'a4'].map((id) => lay.nodes.get(id)!.rel)
    const left = Math.min(...kids.map((k) => k.x))
    const right = Math.max(...kids.map((k) => k.x + k.w))
    expect(Math.abs(left - A.x)).toBeLessThan(6)
    expect(right).toBeLessThanOrEqual(A.x + A.w + 6)
    for (const k of kids) expect(k.y).toBeGreaterThan(A.y + A.h - 6)
  })

  test('treemap: sibling tiles never overlap; collapsed mass beats a leaf', () => {
    const lay = layoutMode('treemap').compute(makeInput())
    const kids = ['a1', 'a2', 'a3', 'a4'].map((id) => lay.nodes.get(id)!.rel)
    for (let i = 0; i < kids.length; i++)
      for (let j = i + 1; j < kids.length; j++)
        expect(rectsOverlap(kids[i]!, kids[j]!)).toBe(false)
    // B (collapsed, subtree 1) vs A region: A's strip is a fill tile.
    expect(lay.nodes.get('A')!.fill).toBe(true)
    expect(lay.nodes.get('B')!.fill).toBe(true)
  })

  test('diagonal: pre-order staircase is monotone in x and y', () => {
    const lay = layoutMode('diagonal').compute(makeInput())
    const order = ['A', 'a1', 'a2', 'a3', 'a4', 'B', 'C']
    for (let i = 1; i < order.length; i++) {
      expect(lay.nodes.get(order[i]!)!.rel.x).toBeGreaterThan(lay.nodes.get(order[i - 1]!)!.rel.x)
      expect(lay.nodes.get(order[i]!)!.rel.y).toBeGreaterThan(lay.nodes.get(order[i - 1]!)!.rel.y)
    }
    // Every dep edge has an explicit elbow route.
    expect(lay.routes.has('a1->a2')).toBe(true)
    expect(lay.routes.has('a3->B')).toBe(true)
  })

  test('outline: indented rows, gutter arcs for every dep', () => {
    const lay = layoutMode('outline').compute(makeInput())
    expect(lay.nodes.get('a1')!.rel.x).toBeGreaterThan(lay.nodes.get('A')!.rel.x)
    // Rows strictly stack.
    const ys = ['A', 'a1', 'a2', 'a3', 'a4', 'B', 'C'].map((id) => lay.nodes.get(id)!.rel.y)
    for (let i = 1; i < ys.length; i++) expect(ys[i]!).toBeGreaterThan(ys[i - 1]!)
    expect(lay.routes.has('a1->a2')).toBe(true)
    expect(lay.routes.has('a3->B')).toBe(true)
  })

  test('force: deterministic and overlap-free', () => {
    const one = layoutMode('force').compute(makeInput())
    const two = layoutMode('force').compute(makeInput())
    for (const id of VISIBLE) {
      expect(one.nodes.get(id)!.rel).toEqual(two.nodes.get(id)!.rel)
    }
    const rects = VISIBLE.map((id) => one.nodes.get(id)!.rel)
    for (let i = 0; i < rects.length; i++)
      for (let j = i + 1; j < rects.length; j++)
        expect(rectsOverlap(rects[i]!, rects[j]!)).toBe(false)
  })

  test('radial: children orbit on a deeper ring than their parent', () => {
    const lay = layoutMode('radial').compute(makeInput())
    // Estimate the shared center from the three top-level cards.
    const center = (id: string) => {
      const r = lay.nodes.get(id)!.rel
      return { x: r.x + r.w / 2, y: r.y + r.h / 2 }
    }
    const tops = ['A', 'B', 'C'].map(center)
    const cx = tops.reduce((a, p) => a + p.x, 0) / 3
    const cy = tops.reduce((a, p) => a + p.y, 0) / 3
    const dist = (p: { x: number; y: number }) => Math.hypot(p.x - cx, p.y - cy)
    const ringTop = Math.max(...tops.map(dist))
    for (const id of ['a1', 'a2', 'a3', 'a4']) {
      expect(dist(center(id))).toBeGreaterThan(ringTop * 0.9)
    }
  })

  test('epics: one ownership column zone per top-level epic', () => {
    const lay = layoutMode('epics').compute(makeInput())
    expect(lay.zones!.length).toBe(3)
    // A's children stay within A's column zone.
    const colA = lay.zones![0]!.rect
    for (const id of ['A', 'a1', 'a2', 'a3', 'a4']) {
      const r = lay.nodes.get(id)!.rel
      expect(r.x).toBeGreaterThanOrEqual(colA.x)
      expect(r.x + r.w).toBeLessThanOrEqual(colA.x + colA.w + 0.5)
    }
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

  test('isUrgent matches meta.priority "urgent" case-insensitively (TE-5)', () => {
    expect(isUrgent({ priority: 'urgent' })).toBe(true)
    expect(isUrgent({ priority: 'URGENT' })).toBe(true)
    expect(isUrgent({ priority: ' Urgent ' })).toBe(true)
    expect(isUrgent({ priority: '' })).toBe(false) // the backend clear
    expect(isUrgent({ priority: 'high' })).toBe(false)
    expect(isUrgent({ priority: null })).toBe(false)
    expect(isUrgent({})).toBe(false)
  })
})

// ─── TE-11: multi-root union helpers ────────────────────────────────────────

import {
  rerootIndex,
  subtreeIds,
  pruneOpenMulti,
  visibleRelatesEdges,
} from '../src/core/dag'

/** Two-tree union fixture: the workload fixture plus a second root
 *  (portfolio) with two entries, one of which has a child. */
const union = (): DagNode[] => [
  ...fixture(),
  node({ id: 'pf', title: 'Portfolio' }),
  node({ id: 'p1', parentId: 'pf' }),
  node({ id: 'p2', parentId: 'pf' }),
  node({ id: 'p2a', parentId: 'p2' }),
]

describe('rerootIndex (TE-11)', () => {
  test('same root returns the same index object (memo-friendly)', () => {
    const idx = buildIndex(union(), ROOT)
    expect(rerootIndex(idx, ROOT)).toBe(idx)
  })

  test('re-rooting steers the visibility walk without rebuilding', () => {
    const idx = buildIndex(union(), ROOT)
    const pidx = rerootIndex(idx, 'pf')
    expect(pidx.byId).toBe(idx.byId)
    expect(visibleIds(pidx, new Set(), false)).toEqual(new Set(['p1', 'p2']))
    expect(visibleIds(idx, new Set(), false)).toEqual(new Set(['a', 'b']))
  })
})

describe('subtreeIds (TE-11)', () => {
  test('all descendants of a root, the root excluded', () => {
    const idx = buildIndex(union(), ROOT)
    expect(subtreeIds(idx, 'pf')).toEqual(new Set(['p1', 'p2', 'p2a']))
    expect(subtreeIds(idx, ROOT)).toEqual(
      new Set(['a', 'b', 'arch', 'a1', 'a2', 'a1x', 'b1', 'archChild']),
    )
  })

  test('leaf root yields the empty set', () => {
    const idx = buildIndex(union(), ROOT)
    expect(subtreeIds(idx, 'p1')).toEqual(new Set())
  })
})

describe('pruneOpenMulti (TE-11)', () => {
  test('an open id survives if visible under ANY loaded root', () => {
    const idx = buildIndex(union(), ROOT)
    // 'a' is a workload container; 'p2' a portfolio container. Pruning
    // against both roots keeps both; against workload only drops 'p2'.
    expect(pruneOpenMulti(idx, [ROOT, 'pf'], ['a', 'p2'], false)).toEqual(['a', 'p2'])
    expect(pruneOpenMulti(idx, [ROOT], ['a', 'p2'], false)).toEqual(['a'])
  })

  test('archived prunes and leaf ids still drop, order preserved', () => {
    const idx = buildIndex(union(), ROOT)
    expect(pruneOpenMulti(idx, [ROOT, 'pf'], ['p2', 'arch', 'a', 'b1'], false)).toEqual([
      'p2',
      'a',
    ])
  })
})

describe('visibleRelatesEdges (TE-11)', () => {
  const rel = (fromId: string, toId: string): DagEdge => ({
    fromId,
    toId,
    kind: 'relates_to',
  })

  test('relates_to with both ends visible, deduped per unordered pair', () => {
    const edges: DagEdge[] = [
      rel('a', 'b'),
      rel('b', 'a'), // reverse duplicate
      rel('a', 'a1'), // a1 not visible (a collapsed)
      { fromId: 'a', toId: 'b', kind: 'depends_on' }, // wrong kind
      rel('a', 'a'), // self loop
    ]
    const vis = new Set(['a', 'b'])
    expect(visibleRelatesEdges(edges, vis)).toEqual([{ key: 'a~b', aId: 'a', bId: 'b' }])
  })

  test('cross-root relates_to qualifies only when both ends are visible', () => {
    const edges = [rel('a', 'p1')]
    expect(visibleRelatesEdges(edges, new Set(['a']))).toEqual([])
    expect(visibleRelatesEdges(edges, new Set(['a', 'p1']))).toEqual([
      { key: 'a~p1', aId: 'a', bId: 'p1' },
    ])
  })
})
