// Unit tests for the approval-inbox domain logic (core/inbox.ts).
// Run with: bun test tests/inbox.test.ts

import { describe, test, expect } from 'bun:test'
import {
  resolveAncestry,
  buildItems,
  sortItems,
  filterItems,
  groupItems,
  groupItemsUnder,
  pendingSubtreeOf,
  collectTags,
  isUrgentPriority,
  splitUrgent,
  shortId,
  shortDate,
  type AncestryNode,
  type PendingItem,
} from '../src/core/inbox'
import type { Facet } from '../src/lib/trak/refs/types'

// ─── helpers ────────────────────────────────────────────────────────────────

function node(id: string, title: string, parentId?: string | null): AncestryNode {
  return { id, title, parentId: parentId ?? null }
}

/** A fetchNode backed by a fixed map that counts every call. */
function fetcher(world: Record<string, AncestryNode>) {
  let calls = 0
  const calledWith: string[] = []
  const fetch = async (id: string): Promise<AncestryNode | null> => {
    calls += 1
    calledWith.push(id)
    return world[id] ?? null
  }
  return { fetch, count: () => calls, calledWith }
}

function item(over: Partial<PendingItem> & { id: string }): PendingItem {
  return {
    title: over.id,
    body: null,
    parentId: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    tags: [],
    priority: null,
    rootId: over.id,
    rootTitle: over.id,
    ancestors: [],
    ...over,
  }
}

// ─── resolveAncestry ────────────────────────────────────────────────────────

describe('resolveAncestry', () => {
  test('resolves root through a chain, fetching only unknown ancestors', async () => {
    // repo -> epic -> ticket; only `ticket` is pending (in the input set).
    const world = {
      repo: node('repo', 'REPO'),
      epic: node('epic', 'EPIC', 'repo'),
    }
    const f = fetcher(world)
    const { byId, fetches } = await resolveAncestry([node('ticket', 'T', 'epic')], f.fetch)
    expect(byId.get('ticket')).toEqual({
      rootId: 'repo',
      rootTitle: 'REPO',
      ancestors: ['epic', 'repo'],
    })
    expect(fetches).toBe(2) // epic + repo, nothing else
  })

  test('pending set seeds the cache — siblings share ancestor fetches', async () => {
    const world = {
      repo: node('repo', 'REPO'),
      epic: node('epic', 'EPIC', 'repo'),
    }
    const f = fetcher(world)
    const pending = [
      node('a', 'A', 'epic'),
      node('b', 'B', 'epic'),
      node('c', 'C', 'epic'),
      node('d', 'D', 'a'), // parent is itself pending: zero extra fetches
    ]
    const { byId, fetches } = await resolveAncestry(pending, f.fetch)
    // 100 siblings or 4 — the ancestors epic+repo are fetched exactly once.
    expect(fetches).toBe(2)
    expect(f.calledWith.sort()).toEqual(['epic', 'repo'])
    expect(byId.get('d')!.rootId).toBe('repo')
    expect(byId.get('d')!.ancestors).toEqual(['a', 'epic', 'repo'])
  })

  test('a root facet in the pending set is its own root', async () => {
    const f = fetcher({})
    const { byId, fetches } = await resolveAncestry([node('r', 'ROOT', null)], f.fetch)
    expect(byId.get('r')).toEqual({ rootId: 'r', rootTitle: 'ROOT', ancestors: [] })
    expect(fetches).toBe(0)
  })

  test('missing parent (deleted) makes the orphan group under itself', async () => {
    const f = fetcher({}) // parent does not resolve
    const { byId } = await resolveAncestry([node('x', 'X', 'gone')], f.fetch)
    expect(byId.get('x')).toEqual({ rootId: 'x', rootTitle: 'X', ancestors: [] })
  })

  test('fetch errors are treated as missing, not thrown', async () => {
    const boom = async (): Promise<AncestryNode | null> => {
      throw new Error('network')
    }
    const { byId } = await resolveAncestry([node('x', 'X', 'gone')], boom)
    expect(byId.get('x')!.rootId).toBe('x')
  })

  test('parent cycles terminate instead of hanging', async () => {
    const world = {
      p1: node('p1', 'P1', 'p2'),
      p2: node('p2', 'P2', 'p1'), // cycle p1 <-> p2
    }
    const f = fetcher(world)
    const { byId } = await resolveAncestry([node('x', 'X', 'p1')], f.fetch)
    const a = byId.get('x')!
    // Walk stops when it would revisit a seen id; root is the last new node.
    expect(a.ancestors).toEqual(['p1', 'p2'])
    expect(a.rootId).toBe('p2')
  })
})

// ─── buildItems ─────────────────────────────────────────────────────────────

describe('buildItems', () => {
  test('merges facet fields with resolved ancestry', () => {
    const facet: Facet = {
      id: 'f1',
      title: 'Ticket',
      body: '# hi',
      parentId: 'epic',
      status: 'pending',
      owner: 'ben',
      createdAt: '2026-06-01T10:00:00Z',
      updatedAt: '2026-06-02T10:00:00Z',
      meta: { priority: 'high', tags: ['rust', 'auth'] },
    }
    const ancestry = new Map([
      ['f1', { rootId: 'repo', rootTitle: 'REPO', ancestors: ['epic', 'repo'] }],
    ])
    const [it] = buildItems([facet], ancestry)
    expect(it).toEqual({
      id: 'f1',
      title: 'Ticket',
      body: '# hi',
      parentId: 'epic',
      createdAt: '2026-06-01T10:00:00Z',
      updatedAt: '2026-06-02T10:00:00Z',
      tags: ['rust', 'auth'],
      priority: 'high',
      rootId: 'repo',
      rootTitle: 'REPO',
      ancestors: ['epic', 'repo'],
    })
  })

  test('missing ancestry falls back to self-rooted', () => {
    const facet = {
      id: 'f1',
      title: 'T',
      status: 'pending',
      owner: 'ben',
      createdAt: 'x',
      updatedAt: 'x',
      meta: {},
    } as Facet
    const [it] = buildItems([facet], new Map())
    expect(it!.rootId).toBe('f1')
    expect(it!.tags).toEqual([])
    expect(it!.priority).toBeNull()
  })
})

// ─── sorting / filtering / grouping ─────────────────────────────────────────

describe('sortItems', () => {
  const items = [
    item({ id: 'old', createdAt: '2026-01-01T00:00:00Z' }),
    item({ id: 'new', createdAt: '2026-06-01T00:00:00Z' }),
    item({ id: 'mid', createdAt: '2026-03-01T00:00:00Z' }),
  ]

  test('newest first (the default)', () => {
    expect(sortItems(items, 'newest').map((i) => i.id)).toEqual(['new', 'mid', 'old'])
  })

  test('oldest first', () => {
    expect(sortItems(items, 'oldest').map((i) => i.id)).toEqual(['old', 'mid', 'new'])
  })

  test('does not mutate the input', () => {
    const before = items.map((i) => i.id)
    sortItems(items, 'newest')
    expect(items.map((i) => i.id)).toEqual(before)
  })

  test('urgent items sort first regardless of date, date order within tiers (TE-5)', () => {
    const mixed = [
      item({ id: 'old', createdAt: '2026-01-01T00:00:00Z' }),
      item({ id: 'old-urgent', createdAt: '2026-01-02T00:00:00Z', priority: 'urgent' }),
      item({ id: 'new', createdAt: '2026-06-01T00:00:00Z' }),
      item({ id: 'new-urgent', createdAt: '2026-05-01T00:00:00Z', priority: 'URGENT' }),
    ]
    expect(sortItems(mixed, 'newest').map((i) => i.id)).toEqual([
      'new-urgent',
      'old-urgent',
      'new',
      'old',
    ])
    expect(sortItems(mixed, 'oldest').map((i) => i.id)).toEqual([
      'old-urgent',
      'new-urgent',
      'old',
      'new',
    ])
  })
})

// ─── urgent promotion (TE-5) ────────────────────────────────────────────────

describe('isUrgentPriority', () => {
  test('matches "urgent" case-insensitively, with whitespace tolerance', () => {
    expect(isUrgentPriority('urgent')).toBe(true)
    expect(isUrgentPriority('URGENT')).toBe(true)
    expect(isUrgentPriority(' Urgent ')).toBe(true)
  })

  test('everything else reads as not urgent — including the backend clear ("")', () => {
    expect(isUrgentPriority('')).toBe(false) // facet.update {priority: ""} = cleared
    expect(isUrgentPriority('high')).toBe(false)
    expect(isUrgentPriority('p0')).toBe(false)
    expect(isUrgentPriority(null)).toBe(false)
    expect(isUrgentPriority(undefined)).toBe(false)
  })
})

describe('splitUrgent', () => {
  test('extracts urgent items for the pinned section, preserving order in both halves', () => {
    const items = [
      item({ id: 'a' }),
      item({ id: 'u1', priority: 'urgent' }),
      item({ id: 'b', priority: 'high' }),
      item({ id: 'u2', priority: 'Urgent' }),
      item({ id: 'c' }),
    ]
    const { urgent, rest } = splitUrgent(items)
    expect(urgent.map((i) => i.id)).toEqual(['u1', 'u2'])
    expect(rest.map((i) => i.id)).toEqual(['a', 'b', 'c'])
  })

  test('no urgent items: everything flows to rest', () => {
    const items = [item({ id: 'a' }), item({ id: 'b' })]
    const { urgent, rest } = splitUrgent(items)
    expect(urgent).toHaveLength(0)
    expect(rest).toHaveLength(2)
  })

  test('composes with groupItemsUnder: groups see only the rest', () => {
    const items = [
      item({ id: 'u', rootId: 'wl', ancestors: ['epicA', 'wl'], priority: 'urgent' }),
      item({ id: 't', rootId: 'wl', ancestors: ['epicA', 'wl'] }),
    ]
    const { urgent, rest } = splitUrgent(items)
    const groups = groupItemsUnder(rest, 'wl', () => 'EPIC A')
    expect(urgent.map((i) => i.id)).toEqual(['u'])
    expect(groups).toHaveLength(1)
    expect(groups[0]!.items.map((i) => i.id)).toEqual(['t'])
  })
})

describe('filterItems', () => {
  const items = [
    item({ id: 'a', title: 'PARITY-1 wire annotations', tags: ['rust'] }),
    item({ id: 'b', title: 'AUTH-3 token refresh', tags: ['auth', 'rust'] }),
    item({ id: 'c', title: 'parity follow-up', tags: [] }),
  ]

  test('text filter is case-insensitive on title', () => {
    expect(filterItems(items, 'PaRiTy', '').map((i) => i.id)).toEqual(['a', 'c'])
  })

  test('tag filter requires exact tag membership', () => {
    expect(filterItems(items, '', 'rust').map((i) => i.id)).toEqual(['a', 'b'])
    expect(filterItems(items, '', 'auth').map((i) => i.id)).toEqual(['b'])
  })

  test('text and tag compose (AND)', () => {
    expect(filterItems(items, 'parity', 'rust').map((i) => i.id)).toEqual(['a'])
  })

  test('empty filters pass everything', () => {
    expect(filterItems(items, '', '')).toHaveLength(3)
  })
})

describe('groupItems', () => {
  test('groups by rootId, preserving item order; group order = first appearance', () => {
    const items = [
      item({ id: 'p1', rootId: 'parity', rootTitle: 'PARITY' }),
      item({ id: 'a1', rootId: 'auth', rootTitle: 'AUTH' }),
      item({ id: 'p2', rootId: 'parity', rootTitle: 'PARITY' }),
    ]
    const groups = groupItems(items)
    expect(groups.map((g) => g.rootTitle)).toEqual(['PARITY', 'AUTH'])
    expect(groups[0]!.items.map((i) => i.id)).toEqual(['p1', 'p2'])
  })

  test('newest-first input surfaces recently-active epics first', () => {
    const items = sortItems(
      [
        item({ id: 'old-backlog', rootId: 'legacy', createdAt: '2025-01-01T00:00:00Z' }),
        item({ id: 'fresh', rootId: 'parity', createdAt: '2026-06-01T00:00:00Z' }),
      ],
      'newest',
    )
    expect(groupItems(items).map((g) => g.rootId)).toEqual(['parity', 'legacy'])
  })
})

describe('groupItemsUnder', () => {
  // The Workload super-root scenario: every execution facet's ABSOLUTE root
  // is `wl`, so plain groupItems would yield one giant group. Splitting one
  // level below `wl` restores epic-level groups.
  const titles: Record<string, string> = { epicA: 'EPIC A', epicB: 'EPIC B' }
  const titleOf = (id: string): string | undefined => titles[id]

  const items = [
    // ancestors are nearest-first, root LAST.
    item({ id: 't1', rootId: 'wl', rootTitle: 'Workload', ancestors: ['epicA', 'wl'] }),
    item({ id: 't2', rootId: 'wl', rootTitle: 'Workload', ancestors: ['mid', 'epicB', 'wl'] }),
    item({ id: 'direct', title: 'DIRECT CHILD', rootId: 'wl', rootTitle: 'Workload', ancestors: ['wl'] }),
    item({ id: 'other', rootId: 'legacy', rootTitle: 'LEGACY', ancestors: ['legacy'] }),
  ]

  test('splits the root group at the child-of-root level, keeps foreign roots', () => {
    const groups = groupItemsUnder(items, 'wl', titleOf)
    expect(groups.map((g) => g.rootId)).toEqual(['epicA', 'epicB', 'direct', 'legacy'])
    expect(groups.map((g) => g.rootTitle)).toEqual([
      'EPIC A',
      'EPIC B',
      'DIRECT CHILD', // a direct child of the split root groups under itself
      'LEGACY',
    ])
  })

  test('unknown epic title falls back to the short id', () => {
    const [g] = groupItemsUnder(
      [item({ id: 'x', rootId: 'wl', ancestors: ['11112222-aaaa-bbbb-cccc-000000000000', 'wl'] })],
      'wl',
      () => undefined,
    )
    expect(g!.rootTitle).toBe('11112222')
  })

  test('null split root degrades to plain groupItems', () => {
    const groups = groupItemsUnder(items, null, titleOf)
    expect(groups.map((g) => g.rootId)).toEqual(['wl', 'legacy'])
  })

  test('group key works with pendingSubtreeOf for approve-all', () => {
    const groups = groupItemsUnder(items, 'wl', titleOf)
    const epicB = groups.find((g) => g.rootId === 'epicB')!
    // approve-all on the epicB group targets exactly its pending descendants.
    expect(pendingSubtreeOf(items, epicB.rootId).map((i) => i.id)).toEqual(['t2'])
  })
})

describe('pendingSubtreeOf', () => {
  const items = [
    item({ id: 'epic', ancestors: ['repo'] }),
    item({ id: 't1', ancestors: ['epic', 'repo'] }),
    item({ id: 't2', ancestors: ['epic', 'repo'] }),
    item({ id: 'other', ancestors: ['elsewhere'] }),
  ]

  test('includes the parent itself plus all pending descendants', () => {
    expect(pendingSubtreeOf(items, 'epic').map((i) => i.id)).toEqual(['epic', 't1', 't2'])
  })

  test('group-root id that is not itself pending still collects descendants', () => {
    expect(pendingSubtreeOf(items, 'repo').map((i) => i.id)).toEqual(['epic', 't1', 't2'])
  })

  test('leaf returns only itself; unknown id returns nothing', () => {
    expect(pendingSubtreeOf(items, 't1').map((i) => i.id)).toEqual(['t1'])
    expect(pendingSubtreeOf(items, 'nope')).toHaveLength(0)
  })
})

describe('small helpers', () => {
  test('collectTags dedupes and sorts', () => {
    const items = [item({ id: 'a', tags: ['z', 'auth'] }), item({ id: 'b', tags: ['auth'] })]
    expect(collectTags(items)).toEqual(['auth', 'z'])
  })

  test('shortId / shortDate', () => {
    expect(shortId('9341b8bd-fb81-49eb-96b9-b4f072d00462')).toBe('9341b8bd')
    expect(shortDate('2026-06-09T12:34:56Z')).toBe('2026-06-09')
  })
})
