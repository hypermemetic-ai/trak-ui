// Unit tests for core/edge-coverage.ts (TE-17: lazy-root edges missing).
//
// The defect: edge fetches raced — the boot-time whole-union "replace"
// (last-writer-wins setEdges) clobbered a lazy root's freshly appended
// edges; refetches for new ids only never healed links wired AFTER their
// facets were first seen. These tests pin the scoped-merge semantics that
// make concurrent fetches commute, and the coverage filter that makes
// ensureEdges idempotent + TTL-refreshing.

import { describe, expect, test } from 'bun:test'
import {
  idsNeedingEdges,
  mergeEdgesFor,
  pruneEdgesTo,
  pruneCoverageTo,
  EDGE_STALE_MS,
} from '../src/core/edge-coverage'
import type { DagEdge } from '../src/core/dag'

const e = (fromId: string, toId: string, kind = 'depends_on'): DagEdge => ({
  fromId,
  toId,
  kind,
})

describe('idsNeedingEdges', () => {
  const cov = new Map([
    ['fresh', 1000],
    ['stale', 0],
  ])

  test('never-covered ids always need a fetch', () => {
    expect(idsNeedingEdges(cov, new Set(), ['new1', 'new2'], Infinity, 1000)).toEqual([
      'new1',
      'new2',
    ])
  })

  test('covered ids are skipped under maxAge=Infinity (ensure once)', () => {
    expect(idsNeedingEdges(cov, new Set(), ['fresh', 'stale', 'new'], Infinity, 10_000)).toEqual([
      'new',
    ])
  })

  test('TTL: ids older than maxAge refetch, fresh ones do not', () => {
    const now = EDGE_STALE_MS + 500
    expect(
      idsNeedingEdges(new Map([['a', 400], ['b', 600]]), new Set(), ['a', 'b'], EDGE_STALE_MS, now),
    ).toEqual(['a'])
  })

  test('maxAge=0 forces a refetch of everything not in flight', () => {
    expect(idsNeedingEdges(cov, new Set(['fresh']), ['fresh', 'stale'], 0, 1000)).toEqual([
      'stale',
    ])
  })

  test('in-flight ids are never double-fetched; duplicates collapse', () => {
    expect(
      idsNeedingEdges(new Map(), new Set(['busy']), ['busy', 'x', 'x'], Infinity, 0),
    ).toEqual(['x'])
  })
})

describe('mergeEdgesFor (scoped merge — the anti-wipe contract)', () => {
  test('replaces edges FROM fetched ids, keeps everything else', () => {
    const prev = [e('a', 'x'), e('a', 'y'), e('b', 'x')]
    const out = mergeEdgesFor(prev, new Set(['a']), [e('a', 'z')])
    expect(out).toEqual([e('b', 'x'), e('a', 'z')])
  })

  test('a fetched id with zero links drops its stale edges (deleted links fall out)', () => {
    const prev = [e('a', 'x'), e('b', 'y')]
    expect(mergeEdgesFor(prev, new Set(['a']), [])).toEqual([e('b', 'y')])
  })

  test('dedupes within the merge (same edge fetched twice)', () => {
    const out = mergeEdgesFor([], new Set(['a']), [e('a', 'x'), e('a', 'x')])
    expect(out).toEqual([e('a', 'x')])
  })

  test('kind participates in identity (depends_on and relates_to coexist)', () => {
    const out = mergeEdgesFor([], new Set(['a']), [e('a', 'x'), e('a', 'x', 'relates_to')])
    expect(out).toHaveLength(2)
  })

  test('TE-17 regression: a whole-union merge does NOT clobber a lazy root merged before it', () => {
    // Timeline of the defect: boot starts fetching Workload ids {w1,w2};
    // a cold deep-link loads spec-root ids {s1,s2} and merges their 3 edges
    // FIRST; then the slow boot fetch lands. The old code replaced the
    // whole list with the boot result — the spec edges vanished.
    const afterLazy = mergeEdgesFor([], new Set(['s1', 's2']), [e('s1', 's2'), e('s2', 's1', 'relates_to')])
    const afterBoot = mergeEdgesFor(afterLazy, new Set(['w1', 'w2']), [e('w1', 'w2')])
    expect(afterBoot).toContainEqual(e('s1', 's2'))
    expect(afterBoot).toContainEqual(e('s2', 's1', 'relates_to'))
    expect(afterBoot).toContainEqual(e('w1', 'w2'))
  })

  test('disjoint merges commute (order does not change the final set)', () => {
    const specFetch = { ids: new Set(['s1']), found: [e('s1', 's2')] }
    const bootFetch = { ids: new Set(['w1']), found: [e('w1', 'w2')] }
    const ab = mergeEdgesFor(mergeEdgesFor([], specFetch.ids, specFetch.found), bootFetch.ids, bootFetch.found)
    const ba = mergeEdgesFor(mergeEdgesFor([], bootFetch.ids, bootFetch.found), specFetch.ids, specFetch.found)
    expect(new Set(ab.map((x) => `${x.fromId}|${x.kind}|${x.toId}`))).toEqual(
      new Set(ba.map((x) => `${x.fromId}|${x.kind}|${x.toId}`)),
    )
  })
})

describe('prune helpers (global refresh drops deleted facets)', () => {
  test('pruneEdgesTo keeps only edges from live ids', () => {
    expect(pruneEdgesTo([e('a', 'x'), e('dead', 'x')], new Set(['a', 'x']))).toEqual([
      e('a', 'x'),
    ])
  })

  test('pruneCoverageTo keeps only live ids', () => {
    const out = pruneCoverageTo(new Map([['a', 1], ['dead', 2]]), new Set(['a']))
    expect([...out.keys()]).toEqual(['a'])
  })
})
