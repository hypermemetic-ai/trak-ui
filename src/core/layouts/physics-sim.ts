// DAG-LAB/physics — a LIVE, interactive force simulation.
//
// Distinct from `force.ts`, which runs the same force model to completion
// once (a deterministic one-shot placement). This module keeps the model
// STATEFUL and ticks it live: nodes repel, deps + containment are springs,
// a global `alpha` cools the system toward rest and REHEATS on a grab so a
// flung node and its neighbors spring back to life. DagView drives a
// requestAnimationFrame loop that calls `step()` and reads `layout()` each
// frame; `grab/drag/release` let the user fling a node around.
//
// Framework-free and DOM-free — bun-testable.

import {
  buildVisibleGraph,
  cardSizeOf,
  normalize,
  type DagLayout,
  type PlacedNode,
  type Pt,
  type Size,
} from '../layout'
import type { LayoutInput } from './types'

// Reused force-model constants (see force.ts).
const SPRING_REST = 200
const SPRING_K = 0.04
const REPULSE = 320000
const CENTER_K = 0.012

// Live-simulation tuning.
const ALPHA_DECAY = 0.04 // per-tick cooling toward 0
const ALPHA_MIN = 0.012 // below this (and nothing grabbed) we're settled
const ALPHA_REHEAT = 0.6 // grab/drag bumps alpha back up so neighbors follow
const VEL_DAMP = 0.86 // velocity damping each tick (keeps the fling lively but bounded)
const VEL_CAP = 60 // max world-units/tick a node may travel
const DEOVERLAP_EVERY = 2 // run rectangle de-overlap every N ticks
const DEOVERLAP_PASSES = 6 // passes per de-overlap tick (cheaper than the one-shot's 40)
const MAX_NODES_FULL = 220 // above this, skip O(n²) repulsion to stay responsive

interface Spring {
  a: string
  b: string
}

export interface PhysicsSim {
  /** (Re)build the visible graph, seed positions, reset velocities, alpha=1. */
  seed: (input: LayoutInput) => void
  /** One integration tick of the force model with cooling. */
  step: () => void
  /** Current positions → a DagLayout (overlay edges follow the nodes). */
  layout: () => DagLayout
  /** Begin dragging a node; it pins to `world` each tick until release. */
  grab: (id: string, world: Pt) => void
  /** Move the grabbed node to `world` (tracks drag velocity). */
  drag: (world: Pt) => void
  /** Release the grabbed node back into the sim with its drag velocity. */
  release: () => void
  /** Current cooling level. */
  alpha: () => number
  /** True when the system is at rest AND nothing is being dragged. */
  settled: () => boolean
  /** Number of seeded nodes (0 = nothing to simulate). */
  size: () => number
}

export function createPhysicsSim(): PhysicsSim {
  let ids: string[] = []
  const pos = new Map<string, Pt>()
  const vel = new Map<string, Pt>()
  const size = new Map<string, Size>()
  let springs: Spring[] = []
  let containment: DagLayout['containment'] = []
  const expanded = new Set<string>()

  let alpha = 0
  let tick = 0

  // Drag state.
  let grabbed: string | null = null
  let grabTarget: Pt | null = null
  let prevGrab: Pt | null = null

  const seed = (input: LayoutInput): void => {
    const g = buildVisibleGraph(input.index, input.open, input.showArchived, input.edges)
    ids = g.nodes.map((n) => n.id)

    // Preserve positions/velocities for nodes that survive a reseed (so a
    // graph tweak doesn't teleport everything); seed newcomers via the same
    // deterministic phyllotaxis spiral force.ts uses.
    const prevPos = new Map(pos)
    const prevVel = new Map(vel)
    pos.clear()
    vel.clear()
    size.clear()
    expanded.clear()

    ids.forEach((id, i) => {
      const keep = prevPos.get(id)
      if (keep) {
        pos.set(id, { x: keep.x, y: keep.y })
        const v = prevVel.get(id)
        vel.set(id, v ? { x: v.x, y: v.y } : { x: 0, y: 0 })
      } else {
        const r = 60 * Math.sqrt(i + 1)
        const th = (i + 1) * 2.399963
        pos.set(id, { x: r * Math.cos(th), y: r * Math.sin(th) })
        vel.set(id, { x: 0, y: 0 })
      }
      size.set(id, cardSizeOf(input.sizes, g.byId.get(id)!))
    })
    for (const id of g.expanded) expanded.add(id)

    springs = [
      ...g.deps.map((d) => ({ a: d.up, b: d.down })),
      ...g.containment.map((c) => ({ a: c.p, b: c.c })),
    ]
    containment = g.containment

    // A grabbed node that vanished on reseed is no longer grabbed.
    if (grabbed && !pos.has(grabbed)) {
      grabbed = null
      grabTarget = null
      prevGrab = null
    }
    alpha = 1
  }

  const step = (): void => {
    if (ids.length === 0) return
    tick++

    // Pin the grabbed node to the drag target (excluded from integration).
    if (grabbed && grabTarget) {
      const p = pos.get(grabbed)
      if (p) {
        p.x = grabTarget.x
        p.y = grabTarget.y
      }
    }

    const force = new Map<string, Pt>(ids.map((id) => [id, { x: 0, y: 0 }]))

    // Pairwise repulsion (capped). O(n²) — fine for ~150 nodes; skip on huge
    // graphs so the loop stays responsive (springs + centering still run).
    if (ids.length <= MAX_NODES_FULL) {
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          const a = pos.get(ids[i]!)!
          const b = pos.get(ids[j]!)!
          let dx = a.x - b.x
          let dy = a.y - b.y
          const d2 = Math.max(400, dx * dx + dy * dy)
          const d = Math.sqrt(d2)
          const f = Math.min(60, REPULSE / d2)
          dx /= d
          dy /= d
          const fa = force.get(ids[i]!)!
          const fb = force.get(ids[j]!)!
          fa.x += dx * f
          fa.y += dy * f
          fb.x -= dx * f
          fb.y -= dy * f
        }
      }
    }

    // Springs over deps + containment.
    for (const s of springs) {
      const a = pos.get(s.a)
      const b = pos.get(s.b)
      if (!a || !b) continue
      const dx = b.x - a.x
      const dy = b.y - a.y
      const d = Math.max(1, Math.hypot(dx, dy))
      const f = (d - SPRING_REST) * SPRING_K
      const fa = force.get(s.a)!
      const fb = force.get(s.b)!
      fa.x += (dx / d) * f
      fa.y += (dy / d) * f
      fb.x -= (dx / d) * f
      fb.y -= (dy / d) * f
    }

    // Weak centering + integrate (velocity Verlet-ish: accumulate force into
    // velocity, damp, cap, advance). `alpha` scales the whole motion so the
    // system glides to rest; a grab reheats it.
    for (const id of ids) {
      if (id === grabbed) continue // pinned — driven by the cursor
      const p = pos.get(id)!
      const f = force.get(id)!
      const v = vel.get(id)!
      f.x -= p.x * CENTER_K
      f.y -= p.y * CENTER_K
      v.x = (v.x + f.x) * VEL_DAMP
      v.y = (v.y + f.y) * VEL_DAMP
      let mvx = v.x * alpha
      let mvy = v.y * alpha
      const mag = Math.hypot(mvx, mvy)
      if (mag > VEL_CAP) {
        const s = VEL_CAP / mag
        mvx *= s
        mvy *= s
      }
      p.x += mvx
      p.y += mvy
    }

    // Rectangle de-overlap sweeps every few ticks (the cards are wide).
    if (tick % DEOVERLAP_EVERY === 0) {
      for (let pass = 0; pass < DEOVERLAP_PASSES; pass++) {
        let moved = false
        for (let i = 0; i < ids.length; i++) {
          for (let j = i + 1; j < ids.length; j++) {
            const ia = ids[i]!
            const ib = ids[j]!
            const a = pos.get(ia)!
            const b = pos.get(ib)!
            const sa = size.get(ia)!
            const sb = size.get(ib)!
            const ox = (sa.w + sb.w) / 2 + 14 - Math.abs(a.x - b.x)
            const oy = (sa.h + sb.h) / 2 + 14 - Math.abs(a.y - b.y)
            if (ox <= 0 || oy <= 0) continue
            moved = true
            // Don't shove the grabbed node — the cursor owns it.
            const aFixed = ia === grabbed
            const bFixed = ib === grabbed
            if (ox < oy) {
              const dir = a.x < b.x ? -1 : 1
              const push = (ox / 2 + 0.5) * dir
              if (!aFixed) a.x += bFixed ? push * 2 : push
              if (!bFixed) b.x -= aFixed ? push * 2 : push
            } else {
              const dir = a.y < b.y ? -1 : 1
              const push = (oy / 2 + 0.5) * dir
              if (!aFixed) a.y += bFixed ? push * 2 : push
              if (!bFixed) b.y -= aFixed ? push * 2 : push
            }
          }
        }
        if (!moved) break
      }
    }

    // Cool toward rest (no decay while a node is grabbed — keep it lively).
    if (!grabbed) {
      alpha = Math.max(0, alpha - ALPHA_DECAY * alpha - ALPHA_DECAY * 0.02)
    }
  }

  const layout = (): DagLayout => {
    const nodes = new Map<string, PlacedNode>()
    for (const id of ids) {
      const p = pos.get(id)!
      const s = size.get(id)!
      const rect = { x: p.x - s.w / 2, y: p.y - s.h / 2, w: s.w, h: s.h }
      nodes.set(id, { rel: rect, abs: rect, expanded: expanded.has(id) })
    }
    const rootSize = normalize(nodes, undefined, 24)
    return {
      nodes,
      routes: new Map<string, Pt[]>(),
      containment,
      rootSize,
      edgeMode: 'overlay',
    }
  }

  const grab = (id: string, world: Pt): void => {
    if (!pos.has(id)) return
    grabbed = id
    grabTarget = { x: world.x, y: world.y }
    prevGrab = { x: world.x, y: world.y }
    const v = vel.get(id)
    if (v) {
      v.x = 0
      v.y = 0
    }
    alpha = Math.max(alpha, ALPHA_REHEAT)
  }

  const drag = (world: Pt): void => {
    if (!grabbed) return
    prevGrab = grabTarget
    grabTarget = { x: world.x, y: world.y }
    alpha = Math.max(alpha, ALPHA_REHEAT)
  }

  const release = (): void => {
    if (!grabbed) return
    const v = vel.get(grabbed)
    if (v && grabTarget && prevGrab) {
      // Carry the fling: the last drag delta becomes release velocity.
      v.x = grabTarget.x - prevGrab.x
      v.y = grabTarget.y - prevGrab.y
    }
    grabbed = null
    grabTarget = null
    prevGrab = null
    alpha = Math.max(alpha, ALPHA_REHEAT)
  }

  return {
    seed,
    step,
    layout,
    grab,
    drag,
    release,
    alpha: () => alpha,
    settled: () => !grabbed && alpha <= ALPHA_MIN,
    size: () => ids.length,
  }
}

/**
 * One seeded + lightly-relaxed frame — what the `physics` mode's `compute`
 * returns so switching INTO the mode shows an organic shape immediately
 * (DagView then takes over with the live rAF loop). Stateless: a fresh sim
 * each call, a handful of warm-up ticks, then the layout.
 */
export function computePhysicsFrame(input: LayoutInput): DagLayout {
  const sim = createPhysicsSim()
  sim.seed(input)
  const warmup = Math.min(40, 8 + sim.size())
  for (let i = 0; i < warmup; i++) sim.step()
  return sim.layout()
}
