// Unit tests for the pure DAG logic: tree indexing, expansion-driven
// visibility, archived pruning, edge resolution/blocking, neighborhoods,
// ancestry chains. Run with `bun test`.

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
