// Unit tests for the Dossier pure logic (TE-8) — status groups, subtree
// progress rollup, intra-scope edge dedup, dependency-prose grouping, title
// helpers, and the dagre scope layout. Run with `bun test`.

import { describe, expect, test } from 'bun:test'
import {
  statusGroup,
  statusHex,
  STATUS_GROUPS,
  subtreeProgress,
  scopeEdges,
  depGroups,
  hasAnyDeps,
  emptyDepGroups,
  codeOf,
  shortId,
  wrapLabel,
  layoutScopeDag,
  smoothPath,
  contextScope,
} from '../src/core/dossier'
import { buildIndex, type DagNode, type DagEdge } from '../src/core/dag'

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

describe('statusGroup', () => {
  test('maps this repo’s statuses onto the prototype palette', () => {
    expect(statusGroup('active')).toBe('active')
    expect(statusGroup('pending')).toBe('queued')
    expect(statusGroup('ready')).toBe('queued')
    expect(statusGroup('done')).toBe('done')
    expect(statusGroup('complete')).toBe('done')
    expect(statusGroup('canceled')).toBe('closed')
    expect(statusGroup('cancelled')).toBe('closed')
    expect(statusGroup('superseded')).toBe('closed')
    expect(statusGroup('archived')).toBe('closed')
    expect(statusGroup('partial')).toBe('partial')
  })

  test('is case-insensitive; unknown statuses read as queued', () => {
    expect(statusGroup('DONE')).toBe('done')
    expect(statusGroup('weird-status')).toBe('queued')
  })

  test('the pastel hexes are the spec', () => {
    expect(statusHex('active')).toBe('#cfe2f3')
    expect(statusHex('pending')).toBe('#fff2cc')
    expect(statusHex('done')).toBe('#d9ead3')
    expect(statusHex('canceled')).toBe('#f4cccc')
    expect(STATUS_GROUPS.partial.hex).toBe('#d0e0e3')
  })
})

describe('subtreeProgress', () => {
  test('counts done over ALL descendants, node itself excluded', () => {
    const idx = buildIndex(
      [
        node('root', 'active', null),
        node('a', 'done', 'root'),
        node('b', 'pending', 'root'),
        node('b1', 'done', 'b'),
        node('b2', 'active', 'b'),
      ],
      'root',
    )
    expect(subtreeProgress(idx, 'root')).toEqual({ done: 2, total: 4 })
    expect(subtreeProgress(idx, 'b')).toEqual({ done: 1, total: 2 })
    expect(subtreeProgress(idx, 'a')).toEqual({ done: 0, total: 0 })
  })

  test('closed statuses count in the total but not as done', () => {
    const idx = buildIndex(
      [node('r', 'active', null), node('x', 'canceled', 'r'), node('y', 'superseded', 'r')],
      'r',
    )
    expect(subtreeProgress(idx, 'r')).toEqual({ done: 0, total: 2 })
  })

  test('archived subtrees are excluded entirely', () => {
    const idx = buildIndex(
      [
        node('r', 'active', null),
        node('arch', 'archived', 'r'),
        node('archkid', 'done', 'arch'),
        node('live', 'done', 'r'),
      ],
      'r',
    )
    expect(subtreeProgress(idx, 'r')).toEqual({ done: 1, total: 1 })
  })

  test('cycle-safe', () => {
    const a = node('a', 'pending', 'b')
    const b = node('b', 'pending', 'a')
    const idx = buildIndex([node('r', 'active', null), a, b], 'r')
    // Whatever containment survives index-building, this must terminate.
    expect(subtreeProgress(idx, 'a').total).toBeGreaterThanOrEqual(0)
  })
})

describe('scopeEdges', () => {
  const kids = new Set(['a', 'b', 'c'])
  const e = (fromId: string, toId: string, kind: string): DagEdge => ({ fromId, toId, kind })

  test('keeps only intra-scope edges, drops self-loops', () => {
    const out = scopeEdges(kids, [
      e('a', 'b', 'depends_on'),
      e('a', 'z', 'depends_on'), // out of scope
      e('z', 'b', 'blocks'), // out of scope
      e('c', 'c', 'relates_to'), // self-loop
    ])
    expect(out).toEqual([e('a', 'b', 'depends_on')])
  })

  test('relates_to dedupes as an undirected pair; directed kinds dedupe per direction', () => {
    const out = scopeEdges(kids, [
      e('a', 'b', 'relates_to'),
      e('b', 'a', 'relates_to'), // same undirected pair
      e('a', 'b', 'depends_on'),
      e('b', 'a', 'depends_on'), // different direction → kept
      e('a', 'b', 'depends_on'), // exact dup → dropped
    ])
    expect(out).toEqual([
      e('a', 'b', 'relates_to'),
      e('a', 'b', 'depends_on'),
      e('b', 'a', 'depends_on'),
    ])
  })

  test('every kind is preserved', () => {
    const out = scopeEdges(kids, [
      e('a', 'b', 'depends_on'),
      e('b', 'c', 'blocks'),
      e('a', 'c', 'relates_to'),
      e('c', 'b', 'duplicates'),
    ])
    expect(out.map((x) => x.kind)).toEqual(['depends_on', 'blocks', 'relates_to', 'duplicates'])
  })
})

describe('depGroups', () => {
  const e = (fromId: string, toId: string, kind: string): DagEdge => ({ fromId, toId, kind })
  const knowsAll = () => true

  test('groups by verb and direction', () => {
    const g = depGroups(
      'me',
      [
        e('me', 'dep', 'depends_on'), // I depend on dep
        e('fan', 'me', 'depends_on'), // fan needs me
        e('me', 'victim', 'blocks'), // I block victim
        e('blocker', 'me', 'blocks'), // blocker blocks me
        e('me', 'rel', 'relates_to'),
        e('me', 'dup', 'duplicates'),
      ],
      knowsAll,
    )
    expect(g.dependsOn.map((r) => r.otherId)).toEqual(['dep'])
    expect(g.neededBy.map((r) => r.otherId)).toEqual(['fan'])
    expect(g.blocks.map((r) => r.otherId)).toEqual(['victim'])
    expect(g.blockedBy.map((r) => r.otherId)).toEqual(['blocker'])
    expect(g.relates.map((r) => r.otherId)).toEqual(['rel'])
    expect(g.duplicates.map((r) => r.otherId)).toEqual(['dup'])
  })

  test('ignores edges not touching the node + self-loops; dedupes relates pairs', () => {
    const g = depGroups(
      'me',
      [
        e('x', 'y', 'depends_on'),
        e('me', 'me', 'blocks'),
        e('me', 'rel', 'relates_to'),
        e('rel', 'me', 'relates_to'),
      ],
      knowsAll,
    )
    expect(g.blocks).toEqual([])
    expect(g.relates.map((r) => r.otherId)).toEqual(['rel'])
  })

  test('marks unknown endpoints external', () => {
    const g = depGroups('me', [e('me', 'ghost', 'depends_on')], (id) => id !== 'ghost')
    expect(g.dependsOn).toEqual([{ otherId: 'ghost', external: true }])
  })

  test('hasAnyDeps', () => {
    expect(hasAnyDeps(emptyDepGroups())).toBe(false)
    const g = emptyDepGroups()
    g.relates.push({ otherId: 'x', external: false })
    expect(hasAnyDeps(g)).toBe(true)
  })
})

describe('contextScope (TE-10)', () => {
  // root → p (scope) → { a, b, c } ; q is a top-level sibling scope.
  const tree = (): DagNode[] => [
    node('root', 'active', null),
    node('p', 'active', 'root'),
    node('q', 'pending', 'root'),
    node('a', 'pending', 'p'),
    node('b', 'pending', 'p'),
    node('c', 'done', 'p'),
  ]

  test('null for the root — roots skip the Context section', () => {
    const idx = buildIndex(tree(), 'root')
    expect(contextScope(idx, 'root', false)).toBeNull()
  })

  test('null for ids outside the index and for orphans', () => {
    const idx = buildIndex(tree(), 'root')
    expect(contextScope(idx, 'ghost', false)).toBeNull()
    const orphanIdx = buildIndex(
      [node('root', 'active', null), node('lost', 'pending', 'nowhere')],
      'root',
    )
    expect(contextScope(orphanIdx, 'lost', false)).toBeNull()
  })

  test('returns the parent and the full sibling cohort, current included', () => {
    const idx = buildIndex(tree(), 'root')
    const ctx = contextScope(idx, 'b', false)!
    expect(ctx.parent.id).toBe('p')
    expect(ctx.siblings.map((s) => s.id)).toEqual(['a', 'b', 'c'])
  })

  test('a top-level facet contextualizes against the Workload root', () => {
    const idx = buildIndex(tree(), 'root')
    const ctx = contextScope(idx, 'p', false)!
    expect(ctx.parent.id).toBe('root')
    expect(ctx.siblings.map((s) => s.id)).toEqual(['p', 'q'])
  })

  test('siblings keep TE-6 resolution order (dependency-first)', () => {
    // a depends_on c → c outranks a; b stays first (createdAt tiebreak).
    const idx = buildIndex(tree(), 'root', [{ fromId: 'a', toId: 'c', kind: 'depends_on' }])
    const ctx = contextScope(idx, 'a', false)!
    expect(ctx.siblings.map((s) => s.id)).toEqual(['b', 'c', 'a'])
  })

  test('archived siblings honor the filter; the current facet never hides', () => {
    const nodes = [...tree(), node('z', 'archived', 'p')]
    const idx = buildIndex(nodes, 'root')
    expect(
      contextScope(idx, 'a', false)!.siblings.map((s) => s.id),
    ).toEqual(['a', 'b', 'c'])
    // (z's derived createdAt lands between b and c — order is by date)
    expect(
      contextScope(idx, 'a', true)!.siblings.map((s) => s.id),
    ).toEqual(['a', 'b', 'z', 'c'])
    // Deep-linked INTO the archived facet with the filter on: you-are-here
    // must still exist, so z joins its own context.
    const hidden = contextScope(idx, 'z', false)!
    expect(hidden.siblings.map((s) => s.id)).toEqual(['a', 'b', 'c', 'z'])
  })

  test('does not mutate the index when re-adding the current facet', () => {
    const nodes = [...tree(), node('z', 'archived', 'p')]
    const idx = buildIndex(nodes, 'root')
    contextScope(idx, 'z', false)
    expect(idx.childrenOf.get('p')!.map((s) => s.id)).toEqual(['a', 'b', 'z', 'c'])
  })
})

describe('title helpers', () => {
  test('codeOf prefers the "CODE — title" prefix', () => {
    expect(codeOf('TE-8 — adopt the dossier')).toBe('TE-8')
    expect(codeOf('short title')).toBe('short title')
    const long = 'a'.repeat(40)
    expect(codeOf(long)).toBe('a'.repeat(28) + '…')
  })

  test('shortId is the 8-char prefix', () => {
    expect(shortId('11111111-2222-3333-4444-555555555555')).toBe('11111111')
  })

  test('wrapLabel wraps to ≤3 lines and truncates the remainder', () => {
    expect(wrapLabel('one two', 20)).toEqual(['one two'])
    const lines = wrapLabel('aaaa bbbb cccc dddd eeee ffff gggg hhhh', 10)
    expect(lines.length).toBe(3)
    expect(lines[2]!.endsWith('…')).toBe(true)
  })
})

describe('layoutScopeDag', () => {
  const kids = [
    { id: 'a', title: 'A — first thing' },
    { id: 'b', title: 'B — second thing' },
    { id: 'c', title: 'C — third thing' },
  ]
  const edges: DagEdge[] = [
    { fromId: 'b', toId: 'a', kind: 'depends_on' },
    { fromId: 'c', toId: 'b', kind: 'blocks' },
  ]

  test('null for a leaf scope', () => {
    expect(layoutScopeDag([], edges)).toBeNull()
  })

  test('lays out every child with positive dimensions', () => {
    const lay = layoutScopeDag(kids, edges)!
    expect(lay.nodes.length).toBe(3)
    expect(lay.width).toBeGreaterThan(0)
    expect(lay.height).toBeGreaterThan(0)
    for (const n of lay.nodes) {
      expect(n.w).toBeGreaterThan(0)
      expect(n.h).toBeGreaterThan(0)
      expect(n.lines.length).toBeGreaterThan(0)
    }
  })

  test('keeps intra-scope edges with routed points and kinds', () => {
    const lay = layoutScopeDag(kids, edges)!
    expect(lay.edges.length).toBe(2)
    const kinds = lay.edges.map((e) => e.kind).sort()
    expect(kinds).toEqual(['blocks', 'depends_on'])
    for (const e of lay.edges) {
      expect(e.points.length).toBeGreaterThanOrEqual(2)
    }
  })

  test('drops out-of-scope edges', () => {
    const lay = layoutScopeDag(kids, [
      ...edges,
      { fromId: 'a', toId: 'zzz', kind: 'depends_on' },
    ])!
    expect(lay.edges.length).toBe(2)
  })

  test('depends_on ranks the dependency above its dependent (TE-9); the route points at the dependent (TE-20)', () => {
    const lay = layoutScopeDag(
      [kids[0]!, kids[1]!],
      [{ fromId: 'b', toId: 'a', kind: 'depends_on' }],
    )!
    const a = lay.nodes.find((n) => n.id === 'a')!
    const b = lay.nodes.find((n) => n.id === 'b')!
    // Execution order: a (the prerequisite — the work you start with) sits
    // ABOVE b (its dependent); reading down is reading forward in time.
    expect(a.y).toBeLessThan(b.y)
    // TE-20: stored semantics unchanged (fromId/toId stay the depends_on
    // pair as trak stores it) — but the ROUTE runs prerequisite →
    // dependent, so the marker-end arrowhead lands on the DEPENDENT
    // ("a needed-by b"), traveling down the page toward the next work.
    const e = lay.edges.find((x) => x.kind === 'depends_on')!
    expect(e.fromId).toBe('b')
    expect(e.toId).toBe('a')
    expect(e.points[0]!.y).toBeLessThan(e.points[e.points.length - 1]!.y)
  })

  test('a 3-chain reads top-to-bottom in execution order (TE-9)', () => {
    // B depends_on A, C depends_on B → A top, B middle, C bottom.
    const lay = layoutScopeDag(kids, [
      { fromId: 'b', toId: 'a', kind: 'depends_on' },
      { fromId: 'c', toId: 'b', kind: 'depends_on' },
    ])!
    const y = (id: string): number => lay.nodes.find((n) => n.id === id)!.y
    expect(y('a')).toBeLessThan(y('b'))
    expect(y('b')).toBeLessThan(y('c'))
  })

  test('blocks ranks the blocker above the blocked (execution order)', () => {
    // c blocks b: the blocker is the prerequisite — it ranks above, and the
    // route runs c → b (downward, marker-end on the blocked node).
    const lay = layoutScopeDag(
      [kids[1]!, kids[2]!],
      [{ fromId: 'c', toId: 'b', kind: 'blocks' }],
    )!
    const b = lay.nodes.find((n) => n.id === 'b')!
    const c = lay.nodes.find((n) => n.id === 'c')!
    expect(c.y).toBeLessThan(b.y)
    const e = lay.edges.find((x) => x.kind === 'blocks')!
    expect(e.points[0]!.y).toBeLessThan(e.points[e.points.length - 1]!.y)
  })

  test('smoothPath emits a drawable path', () => {
    expect(smoothPath([])).toBe('')
    expect(smoothPath([{ x: 0, y: 0 }, { x: 10, y: 10 }])).toBe('M0,0L10,10')
    const d = smoothPath([
      { x: 0, y: 0 },
      { x: 10, y: 10 },
      { x: 20, y: 0 },
    ])
    expect(d.startsWith('M0,0')).toBe(true)
    expect(d).toContain('Q10,10')
  })
})

// ─── TE-11: dossier meta row ────────────────────────────────────────────────

import { metaEntries } from '../src/core/dossier'

describe('metaEntries (TE-11)', () => {
  test('tags first (joined), then scalars in stable key order', () => {
    expect(
      metaEntries({
        repo: 'plexus-substrate',
        active: true,
        tags: ['entry-point', 'rust'],
        branch: 'main',
      }),
    ).toEqual([
      ['tags', 'entry-point, rust'],
      ['active', 'true'],
      ['branch', 'main'],
      ['repo', 'plexus-substrate'],
    ])
  })

  test('hidden keys, null/empty values, and non-scalars are skipped', () => {
    expect(
      metaEntries({
        tenant: 'hypermemetic',
        priority: 'urgent',
        machineRequest: true,
        machine_request: true,
        supersededBy: null,
        note: '   ',
        bag: { nested: true },
        list: [1, 2],
        count: 3,
      }),
    ).toEqual([['count', '3']])
  })

  test('empty meta yields no row', () => {
    expect(metaEntries({})).toEqual([])
    expect(metaEntries({ tags: [] })).toEqual([])
  })
})
