// Live force simulation for the Dossier's embedded Execution DAG ("physics ✨"
// mode). A framework-free, DOM-free sibling of layouts/physics-sim.ts, but
// typed for the SCOPE DAG model (ScopeDagLayout) instead of the full DagIndex:
// the same direct-children cohort layoutScopeDag lays out, relaxed live.
//
// Reuses force.ts's force model (REPULSE/SPRING_REST/SPRING_K/CENTER_K,
// velocity cap + cooling, rectangle de-overlap) and physics-sim.ts's live
// loop shape (seed/step/grab/drag/release/alpha/settled), and sizes its nodes
// with the SAME label-wrap sizing layoutScopeDag uses (codeOf + wrapLabel) so
// ScopeDagSvg renders the result unchanged. Edges are straight `cross`-style
// lines between node centers.
//
// Bun-testable: no SolidJS, no DOM.

import {
  codeOf,
  wrapLabel,
  scopeEdges,
  type ScopeDagLayout,
  type ScopeDagNode,
  type ScopeDagEdge,
} from './dossier'
import type { DagNode, DagEdge } from './dag'
import type { Pt } from './layout'

// Reused force-model constants (force.ts / physics-sim.ts).
const SPRING_REST = 200
const SPRING_K = 0.04
const REPULSE = 320000
const CENTER_K = 0.012

// Live-simulation tuning (mirrors physics-sim.ts).
const ALPHA_DECAY = 0.04
const ALPHA_MIN = 0.012
const ALPHA_REHEAT = 0.6
const VEL_DAMP = 0.86
const VEL_CAP = 60
const DEOVERLAP_EVERY = 2
const DEOVERLAP_PASSES = 6
const MARGIN = 28

interface SimNode {
  id: string
  w: number
  h: number
  lines: string[]
}

interface Spring {
  a: string
  b: string
}

export interface ScopeForceSim {
  /** (Re)seed from a scope's direct-children cohort + the full edge list.
   *  Survivors keep position/velocity; newcomers spawn on the phyllotaxis
   *  spiral. Resets alpha to 1 (reheat). No-op contract: kids.length 0. */
  seed: (kids: readonly Pick<DagNode, 'id' | 'title'>[], edges: readonly DagEdge[]) => void
  /** One integration tick with cooling. */
  step: () => void
  /** Current positions → a ScopeDagLayout (top-left geometry, +MARGIN box). */
  layout: () => ScopeDagLayout | null
  /** Begin dragging a node; pins to `world` (viewBox coords) until release. */
  grab: (id: string, world: Pt) => void
  /** Move the grabbed node to `world` (tracks fling velocity). */
  drag: (world: Pt) => void
  /** Release the grabbed node with its drag velocity (a fling). */
  release: () => void
  /** Current cooling level. */
  alpha: () => number
  /** True when at rest AND nothing is grabbed. */
  settled: () => boolean
  /** Number of seeded nodes (0 = nothing to simulate). */
  size: () => number
}

/** Size a node exactly as layoutScopeDag does (label wrap + box). */
function sizeOf(title: string): { w: number; h: number; lines: string[] } {
  const lines = wrapLabel(codeOf(title), 20)
  const w = Math.max(...lines.map((l) => l.length)) * 6.6 + 26
  return { w: Math.max(w, 64), h: lines.length * 14 + 26, lines }
}

export function createScopeForceSim(): ScopeForceSim {
  let nodes: SimNode[] = []
  const pos = new Map<string, Pt>()
  const vel = new Map<string, Pt>()
  let springs: Spring[] = []

  let alpha = 0
  let tick = 0

  // The last (ox,oy) layout() applied to map sim space → rendered (viewBox)
  // space. grab/drag receive RENDERED coords (the pointer in viewBox units);
  // subtracting this offset converts back to the sim's internal frame so a
  // pinned node lands exactly under the cursor.
  let renderOx = 0
  let renderOy = 0

  let grabbed: string | null = null
  // grabTarget/prevGrab are stored in SIM coords (already de-offset).
  let grabTarget: Pt | null = null
  let prevGrab: Pt | null = null

  const seed = (
    kids: readonly Pick<DagNode, 'id' | 'title'>[],
    edges: readonly DagEdge[],
  ): void => {
    const prevPos = new Map(pos)
    const prevVel = new Map(vel)
    pos.clear()
    vel.clear()

    nodes = kids.map((k) => {
      const s = sizeOf(k.title)
      return { id: k.id, w: s.w, h: s.h, lines: s.lines }
    })

    nodes.forEach((n, i) => {
      const keep = prevPos.get(n.id)
      if (keep) {
        pos.set(n.id, { x: keep.x, y: keep.y })
        const v = prevVel.get(n.id)
        vel.set(n.id, v ? { x: v.x, y: v.y } : { x: 0, y: 0 })
      } else {
        // Deterministic phyllotaxis seed (force.ts).
        const r = 60 * Math.sqrt(i + 1)
        const th = (i + 1) * 2.399963
        pos.set(n.id, { x: r * Math.cos(th), y: r * Math.sin(th) })
        vel.set(n.id, { x: 0, y: 0 })
      }
    })

    // Springs: every intra-scope edge (any kind) pulls its endpoints together,
    // mirroring layoutScopeDag's scopeEdges cohort.
    const idSet = new Set(nodes.map((n) => n.id))
    springs = scopeEdges(idSet, edges).map((e) => ({ a: e.fromId, b: e.toId }))

    if (grabbed && !pos.has(grabbed)) {
      grabbed = null
      grabTarget = null
      prevGrab = null
    }
    alpha = 1
    tick = 0
  }

  const step = (): void => {
    if (nodes.length === 0) return
    tick++

    if (grabbed && grabTarget) {
      const p = pos.get(grabbed)
      if (p) {
        p.x = grabTarget.x
        p.y = grabTarget.y
      }
    }

    const ids = nodes.map((n) => n.id)
    const force = new Map<string, Pt>(ids.map((id) => [id, { x: 0, y: 0 }]))

    // Pairwise repulsion (capped) — the cohort is small (direct children).
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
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

    for (const id of ids) {
      if (id === grabbed) continue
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
        const sc = VEL_CAP / mag
        mvx *= sc
        mvy *= sc
      }
      p.x += mvx
      p.y += mvy
    }

    // Rectangle de-overlap every few ticks (the cards are wide).
    if (tick % DEOVERLAP_EVERY === 0) {
      for (let pass = 0; pass < DEOVERLAP_PASSES; pass++) {
        let moved = false
        for (let i = 0; i < nodes.length; i++) {
          for (let j = i + 1; j < nodes.length; j++) {
            const ia = ids[i]!
            const ib = ids[j]!
            const a = pos.get(ia)!
            const b = pos.get(ib)!
            const sa = nodes[i]!
            const sb = nodes[j]!
            const ox = (sa.w + sb.w) / 2 + 14 - Math.abs(a.x - b.x)
            const oy = (sa.h + sb.h) / 2 + 14 - Math.abs(a.y - b.y)
            if (ox <= 0 || oy <= 0) continue
            moved = true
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

    if (!grabbed) {
      alpha = Math.max(0, alpha - ALPHA_DECAY * alpha - ALPHA_DECAY * 0.02)
    }
  }

  const layout = (): ScopeDagLayout | null => {
    if (nodes.length === 0) return null
    // Bounding box over node rects (centers ± half size), shifted so the box
    // origin is (0,0) + MARGIN — ScopeDagSvg renders top-left geometry.
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const n of nodes) {
      const p = pos.get(n.id)!
      minX = Math.min(minX, p.x - n.w / 2)
      minY = Math.min(minY, p.y - n.h / 2)
      maxX = Math.max(maxX, p.x + n.w / 2)
      maxY = Math.max(maxY, p.y + n.h / 2)
    }
    const ox = MARGIN - minX
    const oy = MARGIN - minY
    renderOx = ox
    renderOy = oy

    const center = new Map<string, Pt>()
    const outNodes: ScopeDagNode[] = nodes.map((n) => {
      const p = pos.get(n.id)!
      const cx = p.x + ox
      const cy = p.y + oy
      center.set(n.id, { x: cx, y: cy })
      return { id: n.id, x: cx - n.w / 2, y: cy - n.h / 2, w: n.w, h: n.h, lines: n.lines }
    })

    let seq = 0
    const outEdges: ScopeDagEdge[] = springs.map((s) => {
      const a = center.get(s.a)!
      const b = center.get(s.b)!
      return {
        key: `force:${s.a}->${s.b}#${seq++}`,
        fromId: s.a,
        toId: s.b,
        kind: 'depends_on',
        points: [a, b],
        labelX: null,
        labelY: null,
        cross: true,
      }
    })

    return {
      width: Math.max(Math.ceil(maxX - minX) + 2 * MARGIN, 80),
      height: Math.max(Math.ceil(maxY - minY) + 2 * MARGIN, 60),
      nodes: outNodes,
      edges: outEdges,
    }
  }

  const grab = (id: string, world: Pt): void => {
    if (!pos.has(id)) return
    grabbed = id
    const sim = { x: world.x - renderOx, y: world.y - renderOy }
    grabTarget = sim
    prevGrab = { x: sim.x, y: sim.y }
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
    grabTarget = { x: world.x - renderOx, y: world.y - renderOy }
    alpha = Math.max(alpha, ALPHA_REHEAT)
  }

  const release = (): void => {
    if (!grabbed) return
    const v = vel.get(grabbed)
    if (v && grabTarget && prevGrab) {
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
    size: () => nodes.length,
  }
}
