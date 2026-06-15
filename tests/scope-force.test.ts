// Unit tests for the Dossier's live scope force sim (scope-force.ts). Mirrors
// the physics-sim test shape: finite positions, cooling to rest, linked nodes
// pulled closer than unlinked, and a grab reheats + pins.

import { describe, expect, test } from 'bun:test'
import { createScopeForceSim } from '../src/core/scope-force'
import type { DagNode, DagEdge } from '../src/core/dag'

let seq = 0
function kid(id: string, title?: string): Pick<DagNode, 'id' | 'title'> {
  seq += 1
  return { id, title: title ?? id }
}
const dep = (from: string, to: string): DagEdge => ({ fromId: from, toId: to, kind: 'depends_on' })

const KIDS = [kid('a'), kid('b'), kid('c'), kid('d')]
// a—b linked; c,d loose.
const EDGES = [dep('a', 'b')]

describe('scope-force live sim', () => {
  test('empty cohort → null layout, size 0', () => {
    const sim = createScopeForceSim()
    sim.seed([], [])
    expect(sim.size()).toBe(0)
    expect(sim.layout()).toBeNull()
    sim.step() // no-op, must not throw
  })

  test('seeds, produces a finite ScopeDagLayout', () => {
    const sim = createScopeForceSim()
    sim.seed(KIDS, EDGES)
    expect(sim.size()).toBe(4)
    for (let i = 0; i < 40; i++) sim.step()
    const lay = sim.layout()!
    expect(lay).not.toBeNull()
    expect(lay.nodes.length).toBe(4)
    expect(lay.width).toBeGreaterThan(0)
    expect(lay.height).toBeGreaterThan(0)
    for (const n of lay.nodes) {
      expect(Number.isFinite(n.x)).toBe(true)
      expect(Number.isFinite(n.y)).toBe(true)
      expect(n.w).toBeGreaterThan(0)
      // top-left geometry sits inside the box (with margin)
      expect(n.x).toBeGreaterThanOrEqual(0)
      expect(n.y).toBeGreaterThanOrEqual(0)
    }
    // One straight cross-edge for the single dep.
    expect(lay.edges.length).toBe(1)
    expect(lay.edges[0]!.points.length).toBe(2)
  })

  test('cools to rest when left alone', () => {
    const sim = createScopeForceSim()
    sim.seed(KIDS, EDGES)
    let guard = 0
    while (!sim.settled() && guard < 2000) {
      sim.step()
      guard++
    }
    expect(sim.settled()).toBe(true)
  })

  test('linked nodes end closer than unlinked ones', () => {
    const sim = createScopeForceSim()
    sim.seed(KIDS, EDGES)
    for (let i = 0; i < 400; i++) sim.step()
    const lay = sim.layout()!
    const c = new Map(lay.nodes.map((n) => [n.id, { x: n.x + n.w / 2, y: n.y + n.h / 2 }]))
    const ab = Math.hypot(c.get('a')!.x - c.get('b')!.x, c.get('a')!.y - c.get('b')!.y)
    const cd = Math.hypot(c.get('c')!.x - c.get('d')!.x, c.get('c')!.y - c.get('d')!.y)
    // The spring binds a—b; loose c,d only repel. Linked pair is the tighter.
    expect(ab).toBeLessThan(cd)
  })

  test('grab reheats + pins, release un-pins', () => {
    const sim = createScopeForceSim()
    sim.seed(KIDS, EDGES)
    let g = 0
    while (!sim.settled() && g < 2000) {
      sim.step()
      g++
    }
    sim.grab('a', { x: 500, y: 500 })
    expect(sim.alpha()).toBeGreaterThan(0.1)
    sim.step()
    let lay = sim.layout()!
    let a = lay.nodes.find((n) => n.id === 'a')!
    // Pinned near the grab target (center ≈ 500,500 in rendered coords).
    expect(Math.abs(a.x + a.w / 2 - 500)).toBeLessThan(40)
    expect(Math.abs(a.y + a.h / 2 - 500)).toBeLessThan(40)
    sim.release()
    expect(sim.settled()).toBe(false) // release reheats
  })
})
