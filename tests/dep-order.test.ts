// Unit tests for dependency-first rendering (TE-6, facet 43941509):
// the stable topological sibling order (chain, diamond, independent
// siblings, cycle fallback, stable tiebreak), terminal-status resolution,
// blocked-set derivation, the topo-aware index, and the inbox group
// ordering. Run with `bun test`.

import { describe, expect, test } from 'bun:test'
import {
  buildIndex,
  blockedIds,
  isTerminalStatus,
  topoOrder,
  visibleEdges,
  visibleIds,
  type DagNode,
  type DagEdge,
} from '../src/core/dag'
import { orderByDependency, type PendingItem } from '../src/core/inbox'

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

const dep = (from: string, to: string): DagEdge => ({
  fromId: from,
  toId: to,
  kind: 'depends_on',
})

const ids = (nodes: readonly DagNode[]): string[] => nodes.map((n) => n.id)

// ─── topoOrder ───────────────────────────────────────────────────────────────

describe('topoOrder', () => {
  test('chain: dependencies first, dependents after — regardless of input order', () => {
    // Input order C, B, A (reverse createdAt of the desired order);
    // B depends on A, C depends on B → A, B, C.
    const items = [node({ id: 'C' }), node({ id: 'B' }), node({ id: 'A' })]
    const edges = [dep('B', 'A'), dep('C', 'B')]
    expect(ids(topoOrder(items, (n) => n.id, edges))).toEqual(['A', 'B', 'C'])
  })

  test('diamond: root first, leaves in input order, sink last', () => {
    // A ← B, A ← C, D depends on B and C.
    const items = [node({ id: 'D' }), node({ id: 'B' }), node({ id: 'C' }), node({ id: 'A' })]
    const edges = [dep('B', 'A'), dep('C', 'A'), dep('D', 'B'), dep('D', 'C')]
    expect(ids(topoOrder(items, (n) => n.id, edges))).toEqual(['A', 'B', 'C', 'D'])
  })

  test('independent siblings keep the input order untouched', () => {
    const items = [node({ id: 'x' }), node({ id: 'y' }), node({ id: 'z' })]
    expect(ids(topoOrder(items, (n) => n.id, []))).toEqual(['x', 'y', 'z'])
    // Edges among OTHER ids don't reorder this set either.
    expect(ids(topoOrder(items, (n) => n.id, [dep('q', 'r')]))).toEqual(['x', 'y', 'z'])
  })

  test('stable tiebreak: same-rank items keep input (createdAt) order', () => {
    // B and C both depend on A; D is independent. Input A, B, C, D —
    // B/C share a rank, D floats: nothing reorders.
    const items = [node({ id: 'A' }), node({ id: 'B' }), node({ id: 'C' }), node({ id: 'D' })]
    const edges = [dep('B', 'A'), dep('C', 'A')]
    expect(ids(topoOrder(items, (n) => n.id, edges))).toEqual(['A', 'B', 'C', 'D'])
    // Swapped input keeps C before B (input order is the tiebreak).
    const swapped = [items[0]!, items[2]!, items[1]!, items[3]!]
    expect(ids(topoOrder(swapped, (n) => n.id, edges))).toEqual(['A', 'C', 'B', 'D'])
  })

  test('cycle fallback: cycle members append in input order — never hangs, never drops', () => {
    // A ⇄ B cycle, C independent, D downstream of the cycle.
    const items = [node({ id: 'C' }), node({ id: 'A' }), node({ id: 'B' }), node({ id: 'D' })]
    const edges = [dep('A', 'B'), dep('B', 'A'), dep('D', 'A')]
    const out = ids(topoOrder(items, (n) => n.id, edges))
    expect(out).toEqual(['C', 'A', 'B', 'D']) // C is free; the rest fall back to input order
    expect(out.length).toBe(4)
  })

  test('self-edges and non-dep kinds are ignored', () => {
    const items = [node({ id: 'B' }), node({ id: 'A' })]
    const edges: DagEdge[] = [
      { fromId: 'B', toId: 'B', kind: 'depends_on' },
      { fromId: 'B', toId: 'A', kind: 'relates_to' },
    ]
    expect(ids(topoOrder(items, (n) => n.id, edges))).toEqual(['B', 'A'])
  })

  test('cross-set edges (dependency outside the sibling set) do not reorder', () => {
    const items = [node({ id: 'B' }), node({ id: 'A' })]
    expect(ids(topoOrder(items, (n) => n.id, [dep('B', 'outside')]))).toEqual(['B', 'A'])
  })
})

// ─── Terminal statuses + blocked set ────────────────────────────────────────

describe('isTerminalStatus', () => {
  test('done / superseded / canceled (both spellings) are terminal, case-insensitively', () => {
    for (const s of ['done', 'DONE', 'superseded', 'canceled', 'cancelled']) {
      expect(isTerminalStatus(s)).toBe(true)
    }
  })

  test('open and archived statuses are NOT terminal', () => {
    for (const s of ['pending', 'ready', 'active', 'archived', 'weird', '']) {
      expect(isTerminalStatus(s)).toBe(false)
    }
  })
})

describe('blockedIds', () => {
  const byId = new Map(
    [
      node({ id: 'open' }),
      node({ id: 'done1', status: 'done' }),
      node({ id: 'sup', status: 'superseded' }),
      node({ id: 'w1' }),
      node({ id: 'w2' }),
      node({ id: 'w3' }),
    ].map((n) => [n.id, n]),
  )

  test('an open dependency blocks; terminal dependencies do not', () => {
    const out = blockedIds(byId, [dep('w1', 'open'), dep('w2', 'done1'), dep('w3', 'sup')])
    expect(out.has('w1')).toBe(true)
    expect(out.has('w2')).toBe(false)
    expect(out.has('w3')).toBe(false)
  })

  test('mixed deps: one open dependency is enough to block', () => {
    const out = blockedIds(byId, [dep('w1', 'done1'), dep('w1', 'open')])
    expect(out.has('w1')).toBe(true)
  })

  test('unknown targets (outside the loaded subtree) never block', () => {
    const out = blockedIds(byId, [dep('w1', 'not-loaded')])
    expect(out.size).toBe(0)
  })

  test('non-dep kinds and self-edges are ignored', () => {
    const out = blockedIds(byId, [
      { fromId: 'w1', toId: 'open', kind: 'relates_to' },
      { fromId: 'w2', toId: 'w2', kind: 'depends_on' },
    ])
    expect(out.size).toBe(0)
  })
})

// ─── visibleEdges blocking uses the terminal set ────────────────────────────

describe('visibleEdges blocking (terminal statuses)', () => {
  test('superseded/canceled upstream reads satisfied, open upstream blocking', () => {
    const ROOT = 'root'
    const nodes = [
      node({ id: ROOT }),
      node({ id: 'up-sup', parentId: ROOT, status: 'superseded' }),
      node({ id: 'up-can', parentId: ROOT, status: 'canceled' }),
      node({ id: 'up-open', parentId: ROOT, status: 'active' }),
      node({ id: 'down', parentId: ROOT }),
    ]
    const idx = buildIndex(nodes, ROOT)
    const vis = visibleIds(idx, new Set(), false)
    const out = new Map(
      visibleEdges(idx, [dep('down', 'up-sup'), dep('down', 'up-can'), dep('down', 'up-open')], vis).map(
        (e) => [e.key, e],
      ),
    )
    expect(out.get('up-sup->down')!.blocking).toBe(false)
    expect(out.get('up-can->down')!.blocking).toBe(false)
    expect(out.get('up-open->down')!.blocking).toBe(true)
  })
})

// ─── buildIndex with edges: topological childrenOf ──────────────────────────

describe('buildIndex dependency-first children', () => {
  const ROOT = 'root'
  const tree = (): DagNode[] => [
    node({ id: ROOT, title: 'Workload' }),
    // createdAt order: c, b, a, d (reverse of the dependency order).
    node({ id: 'c', parentId: ROOT }),
    node({ id: 'b', parentId: ROOT }),
    node({ id: 'a', parentId: ROOT }),
    node({ id: 'd', parentId: ROOT }),
  ]

  test('without edges: plain createdAt order (back-compat)', () => {
    const idx = buildIndex(tree(), ROOT)
    expect(idx.childrenOf.get(ROOT)!.map((n) => n.id)).toEqual(['c', 'b', 'a', 'd'])
  })

  test('with edges: dependencies first, createdAt as the in-rank tiebreak', () => {
    const idx = buildIndex(tree(), ROOT, [dep('b', 'a'), dep('c', 'b')])
    expect(idx.childrenOf.get(ROOT)!.map((n) => n.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  test('cross-parent edges do not leak into a sibling group', () => {
    const nodes = [...tree(), node({ id: 'x', parentId: 'a' })]
    // c depends on x (a's child) — not a sibling of c, so no reorder.
    const idx = buildIndex(nodes, ROOT, [dep('c', 'x')])
    expect(idx.childrenOf.get(ROOT)!.map((n) => n.id)).toEqual(['c', 'b', 'a', 'd'])
  })

  test('sibling depends_on cycle falls back to createdAt order within the cycle', () => {
    const idx = buildIndex(tree(), ROOT, [dep('a', 'b'), dep('b', 'a')])
    // c and d are dependency-free and place first (createdAt order); the
    // a⇄b cycle appends in createdAt order (b before a). Nothing drops.
    expect(idx.childrenOf.get(ROOT)!.map((n) => n.id)).toEqual(['c', 'd', 'b', 'a'])
  })
})

// ─── Inbox group ordering ───────────────────────────────────────────────────

describe('orderByDependency (inbox groups)', () => {
  let iseq = 0
  const item = (id: string): PendingItem => {
    iseq += 1
    return {
      id,
      title: id,
      body: null,
      parentId: 'p',
      createdAt: `2026-06-09T01:00:${String(iseq).padStart(2, '0')}Z`,
      updatedAt: '2026-06-09T01:00:00Z',
      tags: [],
      priority: null,
      rootId: 'root',
      rootTitle: 'Workload',
      ancestors: ['p', 'root'],
    }
  }

  test('dependencies move above dependents; the rest keeps caller order', () => {
    // Caller order (newest-first): C, B, A, Z. B depends on A, C on B.
    const items = [item('C'), item('B'), item('A'), item('Z')]
    const out = orderByDependency(items, [dep('B', 'A'), dep('C', 'B')])
    expect(out.map((it) => it.id)).toEqual(['A', 'B', 'C', 'Z'])
  })

  test('no edges among the items: order untouched', () => {
    const items = [item('C'), item('B'), item('A')]
    expect(orderByDependency(items, [dep('q', 'r')]).map((it) => it.id)).toEqual([
      'C',
      'B',
      'A',
    ])
  })
})
