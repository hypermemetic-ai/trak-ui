// Unit tests for the stable (anchored / local-insert) layout engine.
//
// The contract under test is the graph-playground sibling-drift discipline:
// expanding a node lays its children out LOCALLY and inserts them below the
// parent; every node that was already placed moves 0px. Collapse releases
// the space with the same locality; reset() is the explicit global tidy.
// Run with `bun test`.

import { describe, expect, test } from 'bun:test'
import { createStableLayout } from '../src/core/stable-layout'
import { buildIndex, type DagNode, type DagEdge } from '../src/core/dag'
import type { DagLayout, Rect } from '../src/core/layout'
import type { LayoutInput } from '../src/core/layouts'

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

const ROOT = 'root'
const dep = (down: string, up: string): DagEdge => ({
  fromId: down,
  toId: up,
  kind: 'depends_on',
})

// Populated graph: four epics; e2 has five children with an internal dep
// chain; e3 has three loose children; e2's c plus a deep grandchild chain
// under it for the ancestor-reveal scenario.
const fixture = (): DagNode[] => [
  node({ id: ROOT, title: 'Workload' }),
  node({ id: 'e1', parentId: ROOT, title: 'E1 — first epic' }),
  node({ id: 'e2', parentId: ROOT, title: 'E2 — second epic' }),
  node({ id: 'e3', parentId: ROOT, title: 'E3 — third epic' }),
  node({ id: 'e4', parentId: ROOT, title: 'E4 — fourth epic' }),
  node({ id: 'a', parentId: 'e2', title: 'a task' }),
  node({ id: 'b', parentId: 'e2', title: 'b task' }),
  node({ id: 'c', parentId: 'e2', title: 'c task' }),
  node({ id: 'd', parentId: 'e2', title: 'd task' }),
  node({ id: 'e', parentId: 'e2', title: 'e task' }),
  node({ id: 'x1', parentId: 'e3', title: 'x1 loose' }),
  node({ id: 'x2', parentId: 'e3', title: 'x2 loose' }),
  node({ id: 'x3', parentId: 'e3', title: 'x3 loose' }),
  node({ id: 'g1', parentId: 'c', title: 'g1 grandchild' }),
  node({ id: 'g2', parentId: 'g1', title: 'g2 great-grandchild' }),
]
const EDGES: DagEdge[] = [dep('b', 'a'), dep('c', 'b'), dep('x1', 'c')]

const input = (open: readonly string[]): LayoutInput => ({
  index: buildIndex(fixture(), ROOT),
  open: new Set(open),
  showArchived: false,
  edges: EDGES,
  sizes: new Map(),
  viewportW: 1200,
  viewportH: 800,
})

const rect = (lay: DagLayout, id: string): Rect => {
  const p = lay.nodes.get(id)
  if (!p) throw new Error(`node ${id} not placed`)
  return p.rel
}

/** Max displacement (px) between two layouts over the given ids. */
const drift = (before: DagLayout, after: DagLayout, ids: readonly string[]): number => {
  let worst = 0
  for (const id of ids) {
    const a = rect(before, id)
    const b = rect(after, id)
    worst = Math.max(worst, Math.hypot(b.x - a.x, b.y - a.y))
  }
  return worst
}

const overlaps = (lay: DagLayout): string[] => {
  const entries = [...lay.nodes.entries()]
  const out: string[] = []
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const [ia, a] = entries[i]!
      const [ib, b] = entries[j]!
      if (
        a.rel.x < b.rel.x + b.rel.w - 1 &&
        b.rel.x < a.rel.x + a.rel.w - 1 &&
        a.rel.y < b.rel.y + b.rel.h - 1 &&
        b.rel.y < a.rel.y + a.rel.h - 1
      ) {
        out.push(`${ia} overlaps ${ib}`)
      }
    }
  }
  return out
}

describe('stable layout: local insert', () => {
  test('expand places the new cluster below its parent; sibling drift is 0', () => {
    const engine = createStableLayout()
    const before = engine.compute(input([]))
    expect([...before.nodes.keys()].sort()).toEqual(['e1', 'e2', 'e3', 'e4'])

    const after = engine.compute(input(['e2']))
    // THE sibling-drift assertion: every non-descendant node moved 0px.
    expect(drift(before, after, ['e1', 'e2', 'e3', 'e4'])).toBe(0)
    // The children exist, sit strictly below the expanded parent card,
    // and nothing overlaps.
    const p = rect(after, 'e2')
    for (const kid of ['a', 'b', 'c', 'd', 'e']) {
      expect(rect(after, kid).y).toBeGreaterThan(p.y + p.h - 1)
    }
    expect(overlaps(after)).toEqual([])
  })

  test('cluster is inserted adjacent to its parent (x-overlap with the parent column)', () => {
    const engine = createStableLayout()
    engine.compute(input([]))
    const after = engine.compute(input(['e2']))
    const p = rect(after, 'e2')
    // Cluster bbox.
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    for (const kid of ['a', 'b', 'c', 'd', 'e']) {
      const r = rect(after, kid)
      minX = Math.min(minX, r.x)
      maxX = Math.max(maxX, r.x + r.w)
      minY = Math.min(minY, r.y)
    }
    // Horizontally centered-ish on the parent: the parent's center falls
    // inside the cluster's x-band.
    const pcx = p.x + p.w / 2
    expect(pcx).toBeGreaterThan(minX - 1)
    expect(pcx).toBeLessThan(maxX + 1)
    // Vertically adjacent: the cluster starts within one viewport of the
    // parent (it scans down only when the pocket is occupied).
    expect(minY).toBeLessThan(p.y + p.h + 400)
  })

  test('second expand leaves the first cluster (and everyone else) untouched', () => {
    const engine = createStableLayout()
    engine.compute(input([]))
    const mid = engine.compute(input(['e2']))
    const after = engine.compute(input(['e2', 'e3']))
    const placedBefore = [...mid.nodes.keys()]
    expect(drift(mid, after, placedBefore)).toBe(0)
    for (const kid of ['x1', 'x2', 'x3']) expect(after.nodes.has(kid)).toBe(true)
    expect(overlaps(after)).toEqual([])
  })

  test('collapse releases the cluster and moves nothing else', () => {
    const engine = createStableLayout()
    engine.compute(input([]))
    engine.compute(input(['e2']))
    const mid = engine.compute(input(['e2', 'e3']))
    const after = engine.compute(input(['e3']))
    for (const kid of ['a', 'b', 'c', 'd', 'e']) expect(after.nodes.has(kid)).toBe(false)
    const survivors = [...after.nodes.keys()]
    expect(drift(mid, after, survivors)).toBe(0)
  })

  test('ancestor-reveal chain (multi-level open in one jump) is a single local insert', () => {
    const engine = createStableLayout()
    const before = engine.compute(input([]))
    // Deep-link reveal: e2 -> c -> g1 open at once (selecting g2).
    const after = engine.compute(input(['e2', 'c', 'g1']))
    expect(drift(before, after, ['e1', 'e2', 'e3', 'e4'])).toBe(0)
    for (const id of ['a', 'c', 'g1', 'g2']) expect(after.nodes.has(id)).toBe(true)
    // Containment ties exist for every level of the revealed chain.
    const pairs = after.containment.map((p) => `${p.p}->${p.c}`)
    expect(pairs).toContain('e2->c')
    expect(pairs).toContain('c->g1')
    expect(pairs).toContain('g1->g2')
    expect(overlaps(after)).toEqual([])
  })

  test('recompute with identical input is byte-stable (no creep)', () => {
    const engine = createStableLayout()
    engine.compute(input([]))
    const a = engine.compute(input(['e2']))
    const b = engine.compute(input(['e2']))
    expect(drift(a, b, [...a.nodes.keys()])).toBe(0)
    expect(b.rootSize).toEqual(a.rootSize)
  })

  test('cross-cluster containment edges get synthesized routes', () => {
    const engine = createStableLayout()
    engine.compute(input([]))
    const after = engine.compute(input(['e2']))
    // e2 lives in the root cluster, its children in the inserted cluster —
    // the containment tie must still have a route.
    for (const kid of ['a', 'd']) {
      expect(after.routes.has(`contain:e2->${kid}`)).toBe(true)
    }
  })

  test('reset() forgets the skeleton — the next compute is a fresh global layout', () => {
    const engine = createStableLayout()
    engine.compute(input([]))
    engine.compute(input(['e2']))
    engine.reset()
    const fresh = engine.compute(input(['e2']))
    // Everything still places, nothing overlaps, canvas re-packs from (0,0).
    expect(fresh.nodes.size).toBe(9) // e1..e4 + e2's five children
    expect(overlaps(fresh)).toEqual([])
    let minX = Infinity
    let minY = Infinity
    for (const p of fresh.nodes.values()) {
      minX = Math.min(minX, p.rel.x)
      minY = Math.min(minY, p.rel.y)
    }
    expect(minX).toBeLessThan(1)
    expect(minY).toBeLessThan(1)
  })

  test('size changes re-lay only the affected cluster, anchored in place', () => {
    const engine = createStableLayout()
    engine.compute(input([]))
    const mid = engine.compute(input(['e2']))
    // The measure pass corrects the children's estimated sizes.
    const measured = input(['e2'])
    const sizes = new Map<string, { w: number; h: number }>()
    for (const kid of ['a', 'b', 'c', 'd', 'e']) sizes.set(`card:${kid}`, { w: 180, h: 42 })
    ;(measured as { sizes: typeof sizes }).sizes = sizes
    const after = engine.compute(measured)
    // The top-level skeleton did not move.
    expect(drift(mid, after, ['e1', 'e2', 'e3', 'e4'])).toBe(0)
    expect(overlaps(after)).toEqual([])
    // The re-measured cards carry the measured size.
    expect(rect(after, 'a').w).toBe(180)
    expect(rect(after, 'a').h).toBe(42)
  })
})
