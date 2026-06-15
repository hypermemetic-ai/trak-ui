// CONV-GATHER pure logic: filter the tenant-wide grep result down to the
// facets a conversation spawned (meta.conversation == id) and group by home.
// Run with `bun test`.

import { describe, expect, test } from 'bun:test'
import {
  conversationOf,
  tagsOf,
  spawnedBy,
  groupByHome,
  groupByProject,
  groupByMilestone,
  groupByConcept,
  groupSpawned,
  spawnedTags,
  interEdges,
  toDagNodes,
  visibleSpawned,
  type SpawnedItem,
} from '../src/core/spawned'
import type { DagEdge } from '../src/core/dag'
import type { Facet } from '../src/lib/trak/refs/types'

const facet = (
  id: string,
  opts: {
    conversation?: string
    parentId?: string | null
    status?: string
    title?: string
    tags?: string[]
  } = {},
): Facet => ({
  id,
  title: opts.title ?? id,
  status: opts.status ?? 'active',
  parentId: opts.parentId ?? null,
  body: null,
  owner: 'ben',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  // meta.conversation lives in the extensible bag, not the declared FacetMeta.
  meta: ({
    ...(opts.conversation ? { conversation: opts.conversation } : {}),
    ...(opts.tags ? { tags: opts.tags } : {}),
  }) as unknown as Facet['meta'],
})

const CONV = 'f4bd4902-fae2-44e3-bf8b-5b0bc07d8446'

describe('conversationOf', () => {
  test('reads a string meta.conversation', () => {
    expect(conversationOf(facet('a', { conversation: CONV }))).toBe(CONV)
  })
  test('is null when absent', () => {
    expect(conversationOf(facet('a'))).toBeNull()
  })
  test('is null for a non-string / empty value', () => {
    const f = facet('a')
    ;(f.meta as unknown as Record<string, unknown>)['conversation'] = ''
    expect(conversationOf(f)).toBeNull()
    ;(f.meta as unknown as Record<string, unknown>)['conversation'] = 42
    expect(conversationOf(f)).toBeNull()
  })
})

describe('spawnedBy', () => {
  test('keeps only facets tagged to the conversation', () => {
    const facets = [
      facet('a', { conversation: CONV }),
      facet('b', { conversation: 'other-conv' }),
      facet('c'), // untagged
      facet('d', { conversation: CONV }),
    ]
    const got = spawnedBy(facets, CONV)
    expect(got.map((i) => i.id)).toEqual(['a', 'd'])
  })

  test('excludes the conversation facet itself', () => {
    const facets = [
      facet(CONV, { conversation: CONV }), // self-tagged — must not appear
      facet('x', { conversation: CONV }),
    ]
    expect(spawnedBy(facets, CONV).map((i) => i.id)).toEqual(['x'])
  })

  test('carries id, title, status, and home (parentId)', () => {
    const got = spawnedBy(
      [facet('a', { conversation: CONV, parentId: 'home-1', status: 'closed', title: 'A' })],
      CONV,
    )
    expect(got).toEqual([{ id: 'a', title: 'A', status: 'closed', homeId: 'home-1', tags: [] }])
  })

  test('carries meta.tags (the project/concept axes read these)', () => {
    const got = spawnedBy(
      [facet('a', { conversation: CONV, tags: ['trak-ui', 'view'] })],
      CONV,
    )
    expect(got[0]!.tags).toEqual(['trak-ui', 'view'])
  })

  test('keeps facets across ALL statuses (no status filter)', () => {
    const facets = [
      facet('a', { conversation: CONV, status: 'active' }),
      facet('b', { conversation: CONV, status: 'closed' }),
      facet('c', { conversation: CONV, status: 'done' }),
    ]
    expect(spawnedBy(facets, CONV)).toHaveLength(3)
  })

  test('empty when nothing matches', () => {
    expect(spawnedBy([facet('a', { conversation: 'nope' })], CONV)).toEqual([])
  })
})

describe('groupByHome', () => {
  test('groups items by parentId, named homes before the homeless bucket', () => {
    const items = spawnedBy(
      [
        facet('a', { conversation: CONV, parentId: 'home-1' }),
        facet('b', { conversation: CONV, parentId: null }), // homeless
        facet('c', { conversation: CONV, parentId: 'home-1' }),
        facet('d', { conversation: CONV, parentId: 'home-2' }),
      ],
      CONV,
    )
    const groups = groupByHome(items)
    expect(groups.map((g) => g.homeId)).toEqual(['home-1', 'home-2', null])
    expect(groups[0]!.items.map((i) => i.id)).toEqual(['a', 'c'])
    expect(groups[2]!.homeId).toBeNull()
    expect(groups[2]!.items.map((i) => i.id)).toEqual(['b'])
  })

  test('resolves home titles via titleOf when available', () => {
    const items = spawnedBy([facet('a', { conversation: CONV, parentId: 'home-1' })], CONV)
    const groups = groupByHome(items, (id) => (id === 'home-1' ? 'Home One' : undefined))
    expect(groups[0]!.homeTitle).toBe('Home One')
  })

  test('leaves homeTitle null when the home is not loaded', () => {
    const items = spawnedBy([facet('a', { conversation: CONV, parentId: 'home-x' })], CONV)
    const groups = groupByHome(items)
    expect(groups[0]!.homeTitle).toBeNull()
  })
})

// ─── TE-25: group-by-axis (organize switcher) ───────────────────────────────

describe('tagsOf', () => {
  test('reads a string[] meta.tags', () => {
    expect(tagsOf(facet('a', { tags: ['trak-ui', 'view'] }))).toEqual(['trak-ui', 'view'])
  })
  test('empty when absent', () => {
    expect(tagsOf(facet('a'))).toEqual([])
  })
  test('drops non-string / empty entries defensively', () => {
    const f = facet('a')
    ;(f.meta as unknown as Record<string, unknown>)['tags'] = ['ok', 42, '', null, 'two']
    expect(tagsOf(f)).toEqual(['ok', 'two'])
  })
  test('empty when meta.tags is not an array', () => {
    const f = facet('a')
    ;(f.meta as unknown as Record<string, unknown>)['tags'] = 'trak-ui'
    expect(tagsOf(f)).toEqual([])
  })
})

const item = (
  id: string,
  opts: { tags?: string[]; homeId?: string | null; status?: string } = {},
): SpawnedItem => ({
  id,
  title: id.toUpperCase(),
  status: opts.status ?? 'active',
  homeId: opts.homeId ?? null,
  tags: opts.tags ?? [],
})

describe('groupByProject (tags axis)', () => {
  test('fans a multi-tagged facet OUT into each tag bucket', () => {
    const groups = groupByProject([item('a', { tags: ['trak-ui', 'view'] })])
    expect(groups.map((g) => g.label)).toEqual(['trak-ui', 'view'])
    expect(groups[0]!.items.map((i) => i.id)).toEqual(['a'])
    expect(groups[1]!.items.map((i) => i.id)).toEqual(['a'])
  })

  test('groups by shared tag, buckets ordered by first appearance', () => {
    const groups = groupByProject([
      item('a', { tags: ['trak-ui'] }),
      item('b', { tags: ['plexus-trak'] }),
      item('c', { tags: ['trak-ui'] }),
    ])
    expect(groups.map((g) => g.label)).toEqual(['trak-ui', 'plexus-trak'])
    expect(groups[0]!.items.map((i) => i.id)).toEqual(['a', 'c'])
    expect(groups[1]!.items.map((i) => i.id)).toEqual(['b'])
  })

  test('untagged facets land in a catch-all bucket sorted LAST', () => {
    const groups = groupByProject([
      item('a', { tags: ['skills'] }),
      item('b'), // untagged
    ])
    expect(groups.map((g) => g.label)).toEqual(['skills', '· untagged'])
    expect(groups[1]!.key).toBeNull()
    expect(groups[1]!.items.map((i) => i.id)).toEqual(['b'])
  })

  test('no untagged bucket when every facet has a tag', () => {
    const groups = groupByProject([item('a', { tags: ['x'] })])
    expect(groups).toHaveLength(1)
    expect(groups[0]!.homeId).toBeNull()
  })

  test('empty input yields no groups', () => {
    expect(groupByProject([])).toEqual([])
  })
})

describe('groupByMilestone (parent-scope axis)', () => {
  test('groups by home (parent_id), homeless bucket last, label = title', () => {
    const groups = groupByMilestone(
      [
        item('a', { homeId: 'scope-1' }),
        item('b', { homeId: null }),
        item('c', { homeId: 'scope-1' }),
      ],
      (id) => (id === 'scope-1' ? 'Scope One' : undefined),
    )
    expect(groups.map((g) => g.key)).toEqual(['scope-1', null])
    expect(groups[0]!.label).toBe('Scope One')
    expect(groups[0]!.homeId).toBe('scope-1') // enables the navigate link
    expect(groups[0]!.items.map((i) => i.id)).toEqual(['a', 'c'])
    expect(groups[1]!.label).toBe('forest root')
    expect(groups[1]!.homeId).toBeNull()
  })

  test('falls back to the home id as label when the title is unresolved', () => {
    const groups = groupByMilestone([item('a', { homeId: 'scope-x' })])
    expect(groups[0]!.label).toBe('scope-x')
  })
})

describe('groupByConcept (chosen-tag axis)', () => {
  const items = [
    item('a', { tags: ['trak-ui', 'view'] }),
    item('b', { tags: ['plexus-trak'] }),
    item('c', { tags: ['view'] }),
  ]

  test('partitions into the matching bucket (first) and the rest', () => {
    const groups = groupByConcept(items, 'view')
    expect(groups.map((g) => g.label)).toEqual(['view', '· other'])
    expect(groups[0]!.items.map((i) => i.id)).toEqual(['a', 'c'])
    expect(groups[1]!.items.map((i) => i.id)).toEqual(['b'])
  })

  test('matches case-insensitively as a substring of any tag', () => {
    const groups = groupByConcept([item('a', { tags: ['Trak-UI'] })], 'trak')
    expect(groups[0]!.label).toBe('trak')
    expect(groups[0]!.items.map((i) => i.id)).toEqual(['a'])
  })

  test('only the matching bucket when everything matches', () => {
    const groups = groupByConcept([item('a', { tags: ['view'] })], 'view')
    expect(groups).toHaveLength(1)
    expect(groups[0]!.key).toBe('view')
  })

  test('only the rest bucket when nothing matches', () => {
    const groups = groupByConcept([item('a', { tags: ['x'] })], 'nope')
    expect(groups).toHaveLength(1)
    expect(groups[0]!.label).toBe('· other')
  })

  test('empty/whitespace concept yields one all-items bucket', () => {
    const groups = groupByConcept(items, '   ')
    expect(groups).toHaveLength(1)
    expect(groups[0]!.label).toBe('· other')
    expect(groups[0]!.items).toHaveLength(3)
  })

  test('empty concept with no items yields no groups', () => {
    expect(groupByConcept([], '')).toEqual([])
  })
})

describe('spawnedTags', () => {
  test('distinct tags in first-appearance order', () => {
    const tags = spawnedTags([
      item('a', { tags: ['trak-ui', 'view'] }),
      item('b', { tags: ['plexus-trak', 'view'] }),
      item('c'),
    ])
    expect(tags).toEqual(['trak-ui', 'view', 'plexus-trak'])
  })
})

describe('groupSpawned (axis dispatcher)', () => {
  const items = [
    item('a', { tags: ['trak-ui'], homeId: 'scope-1' }),
    item('b', { tags: ['skills'], homeId: 'scope-2' }),
  ]

  test('dependency axis returns no buckets (the DAG renders it)', () => {
    expect(groupSpawned('dependency', items)).toEqual([])
  })
  test('project axis dispatches to groupByProject', () => {
    expect(groupSpawned('project', items).map((g) => g.label)).toEqual(['trak-ui', 'skills'])
  })
  test('milestone axis dispatches to groupByMilestone with titleOf', () => {
    const groups = groupSpawned('milestone', items, {
      titleOf: (id) => (id === 'scope-1' ? 'Scope One' : undefined),
    })
    expect(groups.map((g) => g.label)).toEqual(['Scope One', 'scope-2'])
  })
  test('concept axis dispatches to groupByConcept with the concept keyword', () => {
    const groups = groupSpawned('concept', items, { concept: 'trak-ui' })
    expect(groups[0]!.label).toBe('trak-ui')
    expect(groups[0]!.items.map((i) => i.id)).toEqual(['a'])
  })
})

describe('interEdges (both-endpoints filter)', () => {
  const set = new Set(['a', 'b', 'c'])
  const e = (fromId: string, toId: string, kind = 'depends_on'): DagEdge => ({
    fromId,
    toId,
    kind,
  })

  test('keeps an edge only when BOTH endpoints are in the set', () => {
    const edges = [
      e('a', 'b'), // both in — kept
      e('a', 'z'), // z outside (cross-home, points at unspawned work) — dropped
      e('z', 'a'), // z outside — dropped
      e('c', 'b'), // both in — kept
    ]
    const got = interEdges(edges, set)
    expect(got.map((x) => `${x.fromId}->${x.toId}`)).toEqual(['a->b', 'c->b'])
  })

  test('preserves the cross-home edges whose ends were both gathered', () => {
    // The point of the gather: a build (in one home) depends_on a spike (in
    // another) — different parents, but both spawned, so the edge survives.
    const got = interEdges([e('build', 'spike')], new Set(['build', 'spike', 'scope']))
    expect(got).toEqual([{ fromId: 'build', toId: 'spike', kind: 'depends_on' }])
  })

  test('drops self-edges', () => {
    expect(interEdges([e('a', 'a')], set)).toEqual([])
  })

  test('dedups per (kind, from, to) but keeps distinct kinds', () => {
    const edges = [e('a', 'b'), e('a', 'b'), e('a', 'b', 'relates_to')]
    const got = interEdges(edges, set)
    expect(got).toHaveLength(2)
    expect(got.map((x) => x.kind).sort()).toEqual(['depends_on', 'relates_to'])
  })

  test('empty set yields no edges', () => {
    expect(interEdges([e('a', 'b')], new Set())).toEqual([])
  })

  test('normalizes to bare DagEdge fields (strips any extras)', () => {
    const got = interEdges([{ fromId: 'a', toId: 'b', kind: 'blocks', elided: true }], set)
    expect(got).toEqual([{ fromId: 'a', toId: 'b', kind: 'blocks' }])
  })
})

describe('toDagNodes', () => {
  test('flattens facets to the DagNode shape', () => {
    const got = toDagNodes([
      facet('a', { conversation: CONV, parentId: 'home-1', status: 'done', title: 'A' }),
    ])
    expect(got).toHaveLength(1)
    expect(got[0]!).toMatchObject({
      id: 'a',
      title: 'A',
      status: 'done',
      parentId: 'home-1',
      owner: 'ben',
    })
  })

  test('null parentId for a forest root, null body default', () => {
    const got = toDagNodes([facet('r', { conversation: CONV, parentId: null })])
    expect(got[0]!.parentId).toBeNull()
    expect(got[0]!.body).toBeNull()
  })
})

const spawnedItem = (id: string, status: string): SpawnedItem => ({
  id,
  title: id,
  status,
  homeId: null,
  tags: [],
})

describe('visibleSpawned (TE-28 hide-archived)', () => {
  const set: SpawnedItem[] = [
    spawnedItem('a', 'active'),
    spawnedItem('b', 'archived'),
    spawnedItem('c', 'done'),
    spawnedItem('d', 'Archived'), // case-insensitive
  ]

  test('hides archived by default (showArchived=false)', () => {
    expect(visibleSpawned(set, false).map((i) => i.id)).toEqual(['a', 'c'])
  })

  test('reveals archived when showArchived=true', () => {
    expect(visibleSpawned(set, true).map((i) => i.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  test('match is case-insensitive on status', () => {
    expect(visibleSpawned([spawnedItem('x', 'ARCHIVED')], false)).toHaveLength(0)
  })

  test('preserves input order and is a fresh array', () => {
    const out = visibleSpawned(set, true)
    expect(out).not.toBe(set)
    expect(out.map((i) => i.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  test('empty in, empty out', () => {
    expect(visibleSpawned([], false)).toEqual([])
    expect(visibleSpawned([], true)).toEqual([])
  })
})
