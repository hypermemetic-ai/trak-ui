// Unit tests for the LIVE physics simulator (DAG-LAB/physics). The pure-
// compute frame is covered by the layout-modes loop in dag.test.ts; here we
// exercise the stateful loop: positions stay finite, the system cools to
// rest, springs pull linked nodes closer than unlinked ones, and a grab
// reheats + pins a node.

import { describe, expect, test } from 'bun:test'
import { buildIndex, type DagNode, type DagEdge } from '../src/core/dag'
import { type Size } from '../src/core/layout'
import { type LayoutInput } from '../src/core/layouts'
import { createPhysicsSim } from '../src/core/layouts/physics-sim'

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

const dep = (down: string, up: string): DagEdge => ({
  fromId: down,
  toId: up,
  kind: 'depends_on',
})

const ROOT = 'root'
// root -> a, b, c, d (all top-level, visible). a depends_on b (linked).
const fixture = (): DagNode[] => [
  node({ id: ROOT, title: 'Workload' }),
  node({ id: 'a', parentId: ROOT }),
  node({ id: 'b', parentId: ROOT }),
  node({ id: 'c', parentId: ROOT }),
  node({ id: 'd', parentId: ROOT }),
]

const input = (): LayoutInput => ({
  index: buildIndex(fixture(), ROOT),
  open: new Set<string>(),
  showArchived: false,
  edges: [dep('a', 'b')],
  sizes: new Map<string, Size>(),
  viewportW: 1200,
  viewportH: 800,
})

describe('createPhysicsSim', () => {
  test('seed → step N keeps every position finite', () => {
    const sim = createPhysicsSim()
    sim.seed(input())
    expect(sim.size()).toBe(4)
    for (let i = 0; i < 200; i++) sim.step()
    const lay = sim.layout()
    for (const id of ['a', 'b', 'c', 'd']) {
      const p = lay.nodes.get(id)!.rel
      for (const v of [p.x, p.y, p.w, p.h]) expect(Number.isFinite(v)).toBe(true)
    }
    expect(lay.rootSize.w).toBeGreaterThan(0)
    expect(lay.edgeMode).toBe('overlay')
  })

  test('cools to rest and reports settled', () => {
    const sim = createPhysicsSim()
    sim.seed(input())
    expect(sim.settled()).toBe(false)
    for (let i = 0; i < 400; i++) sim.step()
    expect(sim.alpha()).toBeLessThan(0.02)
    expect(sim.settled()).toBe(true)
  })

  test('springs pull linked nodes closer than unlinked ones', () => {
    const sim = createPhysicsSim()
    sim.seed(input())
    for (let i = 0; i < 400; i++) sim.step()
    const lay = sim.layout()
    const ctr = (id: string) => {
      const r = lay.nodes.get(id)!.rel
      return { x: r.x + r.w / 2, y: r.y + r.h / 2 }
    }
    const dist = (p: string, q: string) =>
      Math.hypot(ctr(p).x - ctr(q).x, ctr(p).y - ctr(q).y)
    // a—b are spring-linked; c and d only repel. The linked pair settles
    // nearer than the average separation of an unlinked pair.
    const linked = dist('a', 'b')
    const unlinked = (dist('c', 'd') + dist('a', 'c') + dist('b', 'd')) / 3
    expect(linked).toBeLessThan(unlinked)
  })

  test('grab reheats the sim and pins the node to the drag point', () => {
    const sim = createPhysicsSim()
    sim.seed(input())
    for (let i = 0; i < 400; i++) sim.step()
    expect(sim.settled()).toBe(true)
    sim.grab('a', { x: 999, y: -999 })
    expect(sim.settled()).toBe(false) // reheated
    sim.step()
    const p = sim.layout().nodes.get('a')!.rel
    // The grabbed node pins to the world target (rect is centered on it);
    // after normalize the relative offsets are preserved, so check it moved
    // far from the cluster toward the target corner.
    const others = ['b', 'c', 'd'].map((id) => {
      const r = sim.layout().nodes.get(id)!.rel
      return { x: r.x, y: r.y }
    })
    const far = others.every((o) => Math.hypot(p.x - o.x, p.y - o.y) > 200)
    expect(far).toBe(true)
    sim.release()
    for (let i = 0; i < 400; i++) sim.step()
    expect(sim.settled()).toBe(true)
  })
})
