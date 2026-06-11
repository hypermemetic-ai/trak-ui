// Unit tests for the per-root freshness core (TE-15) — the staleness clock
// and the one-root subtree merge that backs refreshRoot.

import { describe, expect, test } from 'bun:test'
import {
  ROOT_STALE_MS,
  isStale,
  rootOfNode,
  mergeRootSubtree,
  type ParentLinked,
} from '../src/core/freshness'

const n = (id: string, parentId: string | null): ParentLinked => ({ id, parentId })

const mapOf = (...nodes: ParentLinked[]): Map<string, ParentLinked> =>
  new Map(nodes.map((x) => [x.id, x]))

describe('isStale', () => {
  test('a never-recorded clock is stale', () => {
    expect(isStale(undefined, 1_000_000)).toBe(true)
  })

  test('fresh inside the TTL, stale at and past it', () => {
    const t0 = 1_000_000
    expect(isStale(t0, t0 + ROOT_STALE_MS - 1)).toBe(false)
    expect(isStale(t0, t0 + ROOT_STALE_MS)).toBe(true)
    expect(isStale(t0, t0 + ROOT_STALE_MS + 1)).toBe(true)
  })

  test('honours a custom TTL', () => {
    expect(isStale(100, 150, 100)).toBe(false)
    expect(isStale(100, 200, 100)).toBe(true)
  })

  test('the markRootStale convention (loadedAt 0) is always stale', () => {
    expect(isStale(0, Date.now())).toBe(true)
  })
})

describe('rootOfNode', () => {
  const m = mapOf(
    n('root', null),
    n('a', 'root'),
    n('aa', 'a'),
    n('other-root', null),
    n('b', 'other-root'),
    n('orphan', 'gone'),
    n('cyc1', 'cyc2'),
    n('cyc2', 'cyc1'),
  )

  test('resolves deep chains to their root', () => {
    expect(rootOfNode(m, 'aa')).toBe('root')
    expect(rootOfNode(m, 'a')).toBe('root')
    expect(rootOfNode(m, 'root')).toBe('root')
    expect(rootOfNode(m, 'b')).toBe('other-root')
  })

  test('unknown ids, broken chains, and cycles resolve to null', () => {
    expect(rootOfNode(m, 'nope')).toBeNull()
    expect(rootOfNode(m, 'orphan')).toBeNull()
    expect(rootOfNode(m, 'cyc1')).toBeNull()
  })
})

describe('mergeRootSubtree', () => {
  const prev = mapOf(
    n('root', null),
    n('a', 'root'),
    n('aa', 'a'),
    n('deleted', 'root'),
    n('other-root', null),
    n('b', 'other-root'),
    n('orphan', 'gone'),
  )

  test('replaces the root subtree: creations in, deletions out', () => {
    const fresh = mapOf(n('root', null), n('a', 'root'), n('aa', 'a'), n('created', 'a'))
    const next = mergeRootSubtree(prev, 'root', fresh)
    expect(next.has('created')).toBe(true)
    expect(next.has('deleted')).toBe(false)
    expect(next.has('a')).toBe(true)
    expect(next.has('aa')).toBe(true)
  })

  test('other roots and orphans pass through untouched', () => {
    const fresh = mapOf(n('root', null))
    const next = mergeRootSubtree(prev, 'root', fresh)
    expect(next.get('b')).toBe(prev.get('b')!)
    expect(next.get('other-root')).toBe(prev.get('other-root')!)
    expect(next.get('orphan')).toBe(prev.get('orphan')!)
    // The whole previous root subtree is gone except what fresh brought.
    expect(next.has('a')).toBe(false)
    expect(next.has('aa')).toBe(false)
  })

  test('updated nodes take the fresh copy', () => {
    const freshA = n('a', 'root')
    const fresh = mapOf(n('root', null), freshA)
    const next = mergeRootSubtree(prev, 'root', fresh)
    expect(next.get('a')).toBe(freshA)
    expect(next.get('a')).not.toBe(prev.get('a')!)
  })

  test('does not mutate the previous map', () => {
    const before = prev.size
    mergeRootSubtree(prev, 'root', mapOf(n('root', null)))
    expect(prev.size).toBe(before)
    expect(prev.has('deleted')).toBe(true)
  })
})
