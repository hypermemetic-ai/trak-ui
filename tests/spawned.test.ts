// CONV-GATHER pure logic: filter the tenant-wide grep result down to the
// facets a conversation spawned (meta.conversation == id) and group by home.
// Run with `bun test`.

import { describe, expect, test } from 'bun:test'
import { conversationOf, spawnedBy, groupByHome } from '../src/core/spawned'
import type { Facet } from '../src/lib/trak/refs/types'

const facet = (
  id: string,
  opts: {
    conversation?: string
    parentId?: string | null
    status?: string
    title?: string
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
  meta: (opts.conversation
    ? { conversation: opts.conversation }
    : {}) as unknown as Facet['meta'],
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
    expect(got).toEqual([{ id: 'a', title: 'A', status: 'closed', homeId: 'home-1' }])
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
