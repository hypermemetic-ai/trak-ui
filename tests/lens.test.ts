// Unit tests for core/lens.ts (TE-16: ready/blocked lenses, hide-mode
// filtering with elided edges) plus the tall-over-wide packing bias.

import { describe, expect, test } from 'bun:test'
import {
  lensPasses,
  collapseThroughHidden,
  lensIndex,
  keepWithAncestors,
  createPersistedChoice,
  type DagLensId,
} from '../src/core/lens'
import { buildIndex, type DagEdge, type DagNode } from '../src/core/dag'
import { packLayout } from '../src/core/layout'
import { layoutScopeDag, SCOPE_PACK_AVAIL } from '../src/core/dossier'
import { layoutSubtreeDag } from '../src/core/subtree-dag'
import type { StorageLike } from '../src/core/dag-depth'

const node = (id: string, over: Partial<DagNode> = {}): DagNode => ({
  id,
  title: id,
  status: 'active',
  parentId: null,
  body: null,
  meta: {},
  owner: 'ben',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
})

const dep = (fromId: string, toId: string): DagEdge => ({ fromId, toId, kind: 'depends_on' })

// ─── lensPasses ─────────────────────────────────────────────────────────────

describe('lensPasses (TE-6 semantics reused)', () => {
  const blocked = new Set(['b'])

  test('ready: open work with no open deps', () => {
    expect(lensPasses('ready', node('r', { status: 'ready' }), blocked)).toBe(true)
    expect(lensPasses('ready', node('r', { status: 'pending' }), blocked)).toBe(true)
    expect(lensPasses('ready', node('b', { status: 'active' }), blocked)).toBe(false) // blocked
    expect(lensPasses('ready', node('d', { status: 'done' }), blocked)).toBe(false) // terminal
    expect(lensPasses('ready', node('a', { status: 'archived' }), blocked)).toBe(false)
  })

  test('blocked: open work WITH open deps', () => {
    expect(lensPasses('blocked', node('b', { status: 'active' }), blocked)).toBe(true)
    expect(lensPasses('blocked', node('x', { status: 'active' }), blocked)).toBe(false)
    // A terminal facet with a leftover edge is not "blocked" — it's over.
    expect(lensPasses('blocked', node('b', { status: 'done' }), blocked)).toBe(false)
  })

  test('active: the in-progress status group (active/open/epic)', () => {
    expect(lensPasses('active', node('x', { status: 'active' }), blocked)).toBe(true)
    expect(lensPasses('active', node('x', { status: 'open' }), blocked)).toBe(true)
    expect(lensPasses('active', node('x', { status: 'pending' }), blocked)).toBe(false)
  })

  test('done: completed, NOT canceled/superseded (closed ≠ done)', () => {
    expect(lensPasses('done', node('x', { status: 'done' }), blocked)).toBe(true)
    expect(lensPasses('done', node('x', { status: 'complete' }), blocked)).toBe(true)
    expect(lensPasses('done', node('x', { status: 'canceled' }), blocked)).toBe(false)
  })

  test('urgent: meta.priority == "urgent" (TE-5)', () => {
    expect(lensPasses('urgent', node('x', { meta: { priority: 'urgent' } }), blocked)).toBe(true)
    expect(lensPasses('urgent', node('x', { meta: { priority: 'high' } }), blocked)).toBe(false)
  })

  test('all passes everything', () => {
    expect(lensPasses('all', node('x', { status: 'archived' }), blocked)).toBe(true)
  })
})

// ─── collapseThroughHidden ──────────────────────────────────────────────────

describe('collapseThroughHidden (elided edges)', () => {
  const cohort = new Set(['a', 'h1', 'h2', 'b', 'c'])

  test('a chain through one hidden node collapses to a dashed elided edge', () => {
    const out = collapseThroughHidden([dep('a', 'h1'), dep('h1', 'b')], cohort, new Set(['h1']))
    expect(out).toEqual([{ fromId: 'a', toId: 'b', kind: 'depends_on', elided: true }])
  })

  test('multi-hop hidden chains collapse transitively', () => {
    const out = collapseThroughHidden(
      [dep('a', 'h1'), dep('h1', 'h2'), dep('h2', 'b')],
      cohort,
      new Set(['h1', 'h2']),
    )
    expect(out).toEqual([{ fromId: 'a', toId: 'b', kind: 'depends_on', elided: true }])
  })

  test('hidden fan-out elides to every visible target, deduped', () => {
    const out = collapseThroughHidden(
      [dep('a', 'h1'), dep('h1', 'b'), dep('h1', 'c')],
      cohort,
      new Set(['h1']),
    )
    const pairs = out.map((e) => `${e.fromId}->${e.toId}`).sort()
    expect(pairs).toEqual(['a->b', 'a->c'])
    expect(out.every((e) => e.elided)).toBe(true)
  })

  test('no elided duplicate when a direct edge already exists', () => {
    const out = collapseThroughHidden(
      [dep('a', 'b'), dep('a', 'h1'), dep('h1', 'b')],
      cohort,
      new Set(['h1']),
    )
    expect(out).toEqual([dep('a', 'b')]) // the direct one, unelided
  })

  test('visible-to-visible edges of every kind pass through; other kinds with a hidden endpoint drop', () => {
    const rel: DagEdge = { fromId: 'a', toId: 'b', kind: 'relates_to' }
    const relHidden: DagEdge = { fromId: 'a', toId: 'h1', kind: 'relates_to' }
    const out = collapseThroughHidden([rel, relHidden], cohort, new Set(['h1']))
    expect(out).toEqual([rel])
  })

  test('cycle through hidden nodes terminates and never self-links', () => {
    const out = collapseThroughHidden(
      [dep('a', 'h1'), dep('h1', 'h2'), dep('h2', 'h1'), dep('h2', 'a')],
      cohort,
      new Set(['h1', 'h2']),
    )
    expect(out).toEqual([]) // only reachable visible target is `a` itself
  })
})

// ─── lensIndex / keepWithAncestors ──────────────────────────────────────────

describe('lensIndex (canvas hide-mode)', () => {
  // root → A(active) → B(done) → C(active); root → D(done)
  const ROOT = 'root'
  const nodes = [
    node(ROOT, { title: 'Workload' }),
    node('A', { parentId: ROOT }),
    node('B', { parentId: 'A', status: 'done' }),
    node('C', { parentId: 'B' }),
    node('D', { parentId: ROOT, status: 'done' }),
  ]
  const idx = buildIndex(nodes, ROOT)

  test('failing nodes leave; kept descendants reparent to the nearest kept ancestor', () => {
    const out = lensIndex(idx, (n) => n.status === 'active')
    expect(out.byId.has('B')).toBe(false)
    expect(out.byId.has('D')).toBe(false)
    expect(out.byId.get('C')?.parentId).toBe('A') // B skipped
    expect(out.childrenOf.get('A')?.map((n) => n.id)).toEqual(['C'])
    expect(out.childrenOf.get(ROOT)?.map((n) => n.id)).toEqual(['A'])
  })

  test('a kept node whose whole chain is hidden reparents to the root', () => {
    const out = lensIndex(idx, (n) => n.id === 'C')
    expect(out.childrenOf.get(ROOT)?.map((n) => n.id)).toEqual(['C'])
    expect(out.byId.get('C')?.parentId).toBe(ROOT)
  })

  test('keepWithAncestors retains containers as structure for passing leaves', () => {
    const ids = new Set(['A', 'B', 'C', 'D'])
    const parentOf = new Map([
      ['A', ROOT],
      ['B', 'A'],
      ['C', 'B'],
      ['D', ROOT],
    ])
    const kept = keepWithAncestors(ids, parentOf, (id) => id === 'C')
    expect([...kept].sort()).toEqual(['A', 'B', 'C']) // B kept as the hull around C
  })
})

// ─── session persistence ────────────────────────────────────────────────────

describe('createPersistedChoice', () => {
  const mem = (): StorageLike & { bag: Map<string, string> } => {
    const bag = new Map<string, string>()
    return {
      bag,
      getItem: (k) => bag.get(k) ?? null,
      setItem: (k, v) => void bag.set(k, v),
    }
  }

  test('round-trips a valid choice; junk reads as the default', () => {
    const s = mem()
    const [lens, setLens] = createPersistedChoice<DagLensId>(s, 'k', ['all', 'ready'], 'all')
    expect(lens()).toBe('all')
    setLens('ready')
    expect(s.bag.get('k')).toBe('ready')
    const [again] = createPersistedChoice<DagLensId>(s, 'k', ['all', 'ready'], 'all')
    expect(again()).toBe('ready')
    s.bag.set('k', 'garbage')
    const [fallback] = createPersistedChoice<DagLensId>(s, 'k', ['all', 'ready'], 'all')
    expect(fallback()).toBe('all')
  })
})

// ─── Tall over wide (TE-16 layout bias) ─────────────────────────────────────

describe('tall-over-wide packing', () => {
  test('packLayout: a field of uniform blocks packs taller than wide', () => {
    const items = Array.from({ length: 12 }, (_, i) => ({
      id: `g${i}`,
      size: { w: 180, h: 40 },
    }))
    const { size } = packLayout(items, 14)
    expect(size.h).toBeGreaterThanOrEqual(size.w)
  })

  test('layoutScopeDag: many loose siblings pack inside the tall budget, never one rank row', () => {
    const kids = Array.from({ length: 14 }, (_, i) => ({
      id: `k${i}`,
      title: `SCOPE-${i} — some long-ish epic title here`,
    }))
    const lay = layoutScopeDag(kids, [])!
    expect(lay.nodes).toHaveLength(14)
    expect(lay.width).toBeLessThanOrEqual(SCOPE_PACK_AVAIL + 40)
    const rows = new Set(lay.nodes.map((n) => Math.round(n.y)))
    expect(rows.size).toBeGreaterThan(1)
  })

  test('layoutScopeDag: connected components still rank top-down (prereq above dependent)', () => {
    const kids = [
      { id: 'a', title: 'A' },
      { id: 'b', title: 'B' },
    ]
    const lay = layoutScopeDag(kids, [dep('b', 'a')])! // b depends on a
    const ya = lay.nodes.find((n) => n.id === 'a')!.y
    const yb = lay.nodes.find((n) => n.id === 'b')!.y
    expect(ya).toBeLessThan(yb)
  })

  test('layoutSubtreeDag hide-mode: layout shrinks and elided edges appear', () => {
    // root → P → {a(active), h(done), b(active)} with a→h→b dep chain.
    const ROOT = 'root'
    const nodes = [
      node(ROOT, { title: 'Workload' }),
      node('P', { parentId: ROOT }),
      node('a', { parentId: 'P' }),
      node('h', { parentId: 'P', status: 'done' }),
      node('b', { parentId: 'P' }),
    ]
    const idx = buildIndex(nodes, ROOT)
    const edges = [dep('a', 'h'), dep('h', 'b')]
    const full = layoutSubtreeDag(idx, ROOT, edges, false)!
    const hid = layoutSubtreeDag(idx, ROOT, edges, false, (n) => n.status !== 'done')!
    expect(hid.nodes.map((n) => n.id).sort()).toEqual(['a', 'b'])
    expect(full.nodes).toHaveLength(3) // a, h, b are leaves; P is the hull
    expect(hid.width * hid.height).toBeLessThan(full.width * full.height)
    const elided = hid.edges.filter((e) => e.elided)
    expect(elided).toHaveLength(1)
    expect(elided[0]!.fromId).toBe('a')
    expect(elided[0]!.toId).toBe('b')
  })

  test('layoutSubtreeDag hide-mode: a failing container with passing leaves stays as a hull', () => {
    const ROOT = 'root'
    const nodes = [
      node(ROOT, { title: 'Workload' }),
      node('P', { parentId: ROOT, status: 'done' }), // fails the lens…
      node('a', { parentId: 'P' }), // …but its child passes
    ]
    const idx = buildIndex(nodes, ROOT)
    const lay = layoutSubtreeDag(idx, ROOT, [], false, (n) => n.status !== 'done')!
    expect(lay.hulls?.map((h) => h.id)).toEqual(['P'])
    expect(lay.nodes.map((n) => n.id)).toEqual(['a'])
  })
})
