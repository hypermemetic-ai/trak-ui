// Unit tests for the TE-12 "All" depth — subtree extraction, cohort
// projection, the nested-hull layout (containment geometry, TE-9 ordering
// across groups, cross-cohort overlay edges), and the session-local depth
// choice. Run with `bun test`.

import { describe, expect, test } from 'bun:test'
import {
  subtreeScope,
  projectToCohort,
  layoutSubtreeDag,
  crossRoute,
  HULL_PAD,
  HULL_HEADER,
} from '../src/core/subtree-dag'
import { createDagDepth, readStoredDepth, DAG_DEPTH_KEY } from '../src/core/dag-depth'
import { buildIndex, type DagNode, type DagEdge } from '../src/core/dag'
import type { ScopeDagHull, ScopeDagNode } from '../src/core/dossier'

const node = (id: string, status: string, parentId: string | null, title = id): DagNode => ({
  id,
  title,
  status,
  parentId,
  body: null,
  meta: {},
  owner: 'ben',
  createdAt: `2026-01-0${(id.charCodeAt(0) % 8) + 1}T00:00:00Z`,
  updatedAt: '2026-01-01T00:00:00Z',
})

const dep = (fromId: string, toId: string): DagEdge => ({ fromId, toId, kind: 'depends_on' })

// Fixture:
//   root
//   ├─ a            (leaf)
//   ├─ b            (scope)
//   │  ├─ b1        (leaf)
//   │  └─ b2        (scope)
//   │     ├─ b2x    (leaf)
//   │     └─ b2y    (leaf)
//   └─ c            (archived leaf)
// Edges: b1 depends_on a (cross-cohort), b2y depends_on b2x (deep
// intra-cohort), b relates_to a (top-level direct).
const FOREST: DagNode[] = [
  node('root', 'active', null),
  node('a', 'pending', 'root'),
  node('b', 'active', 'root'),
  node('b1', 'pending', 'b'),
  node('b2', 'active', 'b'),
  node('b2x', 'pending', 'b2'),
  node('b2y', 'pending', 'b2'),
  node('c', 'archived', 'root'),
]
const EDGES: DagEdge[] = [
  dep('b1', 'a'),
  dep('b2y', 'b2x'),
  { fromId: 'b', toId: 'a', kind: 'relates_to' },
]
const idx = () => buildIndex(FOREST, 'root', EDGES)

const center = (r: { x: number; y: number; w: number; h: number }) => ({
  x: r.x + r.w / 2,
  y: r.y + r.h / 2,
})
const contains = (
  outer: { x: number; y: number; w: number; h: number },
  innerRect: { x: number; y: number; w: number; h: number },
) =>
  innerRect.x >= outer.x &&
  innerRect.y >= outer.y &&
  innerRect.x + innerRect.w <= outer.x + outer.w &&
  innerRect.y + innerRect.h <= outer.y + outer.h

describe('subtreeScope', () => {
  test('collects every renderable descendant, root excluded', () => {
    const s = subtreeScope(idx(), 'root', false)
    expect([...s.ids].sort()).toEqual(['a', 'b', 'b1', 'b2', 'b2x', 'b2y'])
    expect(s.parentOf.get('b2x')).toBe('b2')
    expect(s.parentOf.get('b2')).toBe('b')
    expect(s.parentOf.get('b')).toBe('root')
  })

  test('archived subtrees prune unless shown', () => {
    expect(subtreeScope(idx(), 'root', false).ids.has('c')).toBe(false)
    expect(subtreeScope(idx(), 'root', true).ids.has('c')).toBe(true)
  })

  test('scopes to the given root, not the index root', () => {
    const s = subtreeScope(idx(), 'b', false)
    expect([...s.ids].sort()).toEqual(['b1', 'b2', 'b2x', 'b2y'])
  })

  test('cycle-safe', () => {
    const cyc = buildIndex(
      [node('root', 'active', null), node('x', 'active', 'root'), node('y', 'active', 'x')],
      'root',
    )
    // Force a stored cycle: y's child is x again.
    cyc.childrenOf.set('y', [cyc.byId.get('x')!])
    const s = subtreeScope(cyc, 'root', false)
    expect([...s.ids].sort()).toEqual(['x', 'y'])
  })
})

describe('projectToCohort', () => {
  test('projects deep ids to their cohort ancestor; ids in the cohort map to themselves', () => {
    const { parentOf } = subtreeScope(idx(), 'root', false)
    expect(projectToCohort(parentOf, 'root', 'b2x')).toBe('b')
    expect(projectToCohort(parentOf, 'b', 'b2x')).toBe('b2')
    expect(projectToCohort(parentOf, 'b2', 'b2x')).toBe('b2x')
    expect(projectToCohort(parentOf, 'root', 'a')).toBe('a')
  })

  test('null for ids outside the cohort', () => {
    const { parentOf } = subtreeScope(idx(), 'root', false)
    expect(projectToCohort(parentOf, 'b2', 'a')).toBe(null)
    expect(projectToCohort(parentOf, 'b', 'unknown')).toBe(null)
  })
})

describe('layoutSubtreeDag', () => {
  test('null for a leaf scope', () => {
    expect(layoutSubtreeDag(idx(), 'a', EDGES, false)).toBe(null)
  })

  test('leaves become nodes, internal scopes become hulls (with depths)', () => {
    const lay = layoutSubtreeDag(idx(), 'root', EDGES, false)!
    expect(lay.nodes.map((n) => n.id).sort()).toEqual(['a', 'b1', 'b2x', 'b2y'])
    expect((lay.hulls ?? []).map((h) => h.id).sort()).toEqual(['b', 'b2'])
    const byId = new Map((lay.hulls ?? []).map((h) => [h.id, h]))
    expect(byId.get('b')!.depth).toBe(0)
    expect(byId.get('b2')!.depth).toBe(1)
    const nById = new Map(lay.nodes.map((n) => [n.id, n]))
    expect(nById.get('a')!.depth).toBe(0)
    expect(nById.get('b2x')!.depth).toBe(2)
  })

  test('hulls geometrically contain their content (header strip respected)', () => {
    const lay = layoutSubtreeDag(idx(), 'root', EDGES, false)!
    const hulls = new Map<string, ScopeDagHull>((lay.hulls ?? []).map((h) => [h.id, h]))
    const nodes = new Map<string, ScopeDagNode>(lay.nodes.map((n) => [n.id, n]))
    const b = hulls.get('b')!
    const b2 = hulls.get('b2')!
    expect(contains(b, b2)).toBe(true)
    expect(contains(b, nodes.get('b1')!)).toBe(true)
    expect(contains(b2, nodes.get('b2x')!)).toBe(true)
    expect(contains(b2, nodes.get('b2y')!)).toBe(true)
    // Content starts below the hull's header strip.
    expect(b2.y).toBeGreaterThanOrEqual(b.y + HULL_HEADER - 0.01)
    expect(nodes.get('b2x')!.y).toBeGreaterThanOrEqual(b2.y + HULL_HEADER - 0.01)
    // …and inside the side padding.
    expect(b2.x).toBeGreaterThanOrEqual(b.x + HULL_PAD - 0.01)
  })

  test('TE-9 across groups: a lifted depends_on ranks the prerequisite above', () => {
    // b1 (inside b) depends_on a (top level) → hull b must sit BELOW a.
    const lay = layoutSubtreeDag(idx(), 'root', EDGES, false)!
    const a = lay.nodes.find((n) => n.id === 'a')!
    const b = (lay.hulls ?? []).find((h) => h.id === 'b')!
    expect(center(a).y).toBeLessThan(center(b).y)
  })

  test('TE-9 inside a deep cohort: rendered route + prerequisite above', () => {
    const lay = layoutSubtreeDag(idx(), 'root', EDGES, false)!
    const e = lay.edges.find((x) => x.fromId === 'b2y' && x.toId === 'b2x')!
    expect(e.kind).toBe('depends_on')
    expect(e.cross).toBeFalsy()
    expect(e.points.length).toBeGreaterThanOrEqual(2)
    const nodes = new Map(lay.nodes.map((n) => [n.id, n]))
    expect(center(nodes.get('b2x')!).y).toBeLessThan(center(nodes.get('b2y')!).y)
    // TE-20: the ROUTE runs prerequisite (b2x) → dependent (b2y) — downward,
    // marker-end on the next work. Stored fromId/toId unchanged above.
    expect(e.points[0]!.y).toBeLessThan(e.points[e.points.length - 1]!.y)
    // Deep edges carry no label (clutter control); top-level direct ones do.
    expect(e.labelX).toBe(null)
    const rel = lay.edges.find((x) => x.kind === 'relates_to')!
    expect(rel.labelX).not.toBe(null)
  })

  test('cross-cohort edges render as marked overlays between real endpoints', () => {
    const lay = layoutSubtreeDag(idx(), 'root', EDGES, false)!
    const x = lay.edges.find((e) => e.fromId === 'b1' && e.toId === 'a')!
    expect(x.cross).toBe(true)
    expect(x.kind).toBe('depends_on')
    expect(x.points.length).toBeGreaterThanOrEqual(2)
    // Exactly one rendering per scoped edge: the cross edge is not ALSO routed.
    expect(lay.edges.filter((e) => e.fromId === 'b1' && e.toId === 'a')).toHaveLength(1)
    // TE-20: the overlay ROUTE runs prerequisite (a) → dependent (b1), so
    // the marker-end arrowhead points at the next work.
    const nodes = new Map(lay.nodes.map((n) => [n.id, n]))
    const d2 = (p: { x: number; y: number }, n: ScopeDagNode): number =>
      (p.x - center(n).x) ** 2 + (p.y - center(n).y) ** 2
    const first = x.points[0]!
    const last = x.points[x.points.length - 1]!
    expect(d2(first, nodes.get('a')!)).toBeLessThan(d2(first, nodes.get('b1')!))
    expect(d2(last, nodes.get('b1')!)).toBeLessThan(d2(last, nodes.get('a')!))
  })

  test('mid-tree scope: All on b shows the grandchildren b2x/b2y', () => {
    const lay = layoutSubtreeDag(idx(), 'b', EDGES, false)!
    expect(lay.nodes.map((n) => n.id).sort()).toEqual(['b1', 'b2x', 'b2y'])
    expect((lay.hulls ?? []).map((h) => h.id)).toEqual(['b2'])
    // b1 depends_on a: a is OUTSIDE this scope — the edge must not leak in.
    expect(lay.edges.some((e) => e.toId === 'a' || e.fromId === 'a')).toBe(false)
  })

  test('every geometry lands inside the reported canvas', () => {
    const lay = layoutSubtreeDag(idx(), 'root', EDGES, false)!
    for (const n of [...lay.nodes, ...(lay.hulls ?? [])]) {
      expect(n.x).toBeGreaterThanOrEqual(0)
      expect(n.y).toBeGreaterThanOrEqual(0)
      expect(n.x + n.w).toBeLessThanOrEqual(lay.width + 0.01)
      expect(n.y + n.h).toBeLessThanOrEqual(lay.height + 0.01)
    }
  })
})

describe('crossRoute', () => {
  test('vertical pairs attach bottom→top with a 3-point bow', () => {
    const pts = crossRoute({ x: 0, y: 0, w: 40, h: 20 }, { x: 0, y: 100, w: 40, h: 20 })
    expect(pts).toHaveLength(3)
    expect(pts[0]).toEqual({ x: 20, y: 20 })
    expect(pts[2]).toEqual({ x: 20, y: 100 })
  })

  test('horizontal pairs attach side→side', () => {
    const pts = crossRoute({ x: 0, y: 0, w: 40, h: 20 }, { x: 200, y: 0, w: 40, h: 20 })
    expect(pts[0]).toEqual({ x: 40, y: 10 })
    expect(pts[2]).toEqual({ x: 200, y: 10 })
  })
})

describe('dag-depth (session-local choice)', () => {
  const fakeStorage = (init: Record<string, string> = {}) => {
    const m = new Map(Object.entries(init))
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      dump: m,
    }
  }

  test('the DEFAULT is direct — pinned', () => {
    expect(readStoredDepth(null)).toBe('direct')
    expect(readStoredDepth(fakeStorage())).toBe('direct')
    const [depth] = createDagDepth(fakeStorage())
    expect(depth()).toBe('direct')
  })

  test('junk or throwing storage reads as the direct default', () => {
    expect(readStoredDepth(fakeStorage({ [DAG_DEPTH_KEY]: 'everything' }))).toBe('direct')
    expect(
      readStoredDepth({
        getItem: () => {
          throw new Error('denied')
        },
        setItem: () => {},
      }),
    ).toBe('direct')
  })

  test('setting persists to storage and hydrates the next session signal', () => {
    const store = fakeStorage()
    const [depth, setDepth] = createDagDepth(store)
    setDepth('all')
    expect(depth()).toBe('all')
    expect(store.dump.get(DAG_DEPTH_KEY)).toBe('all')
    const [next] = createDagDepth(store)
    expect(next()).toBe('all')
  })

  test('a throwing setItem keeps the in-memory choice', () => {
    const [depth, setDepth] = createDagDepth({
      getItem: () => null,
      setItem: () => {
        throw new Error('quota')
      },
    })
    setDepth('all')
    expect(depth()).toBe('all')
  })
})
