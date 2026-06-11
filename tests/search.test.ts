// Unit tests for the global-search core (TE-14) — fuzzy ranking, the
// two-tier merge, the grep pattern, and the recents list.

import { describe, expect, test } from 'bun:test'
import {
  scoreWord,
  fuzzyScore,
  searchLoaded,
  mergeServerResults,
  escapeRegExp,
  grepPattern,
  pushRecent,
  RECENTS_MAX,
  type SearchEntry,
  type RankedResult,
} from '../src/core/search'

const entry = (id: string, title: string, status = 'active'): SearchEntry => ({
  id,
  title,
  status,
})

describe('scoreWord', () => {
  test('substring beats subsequence', () => {
    const sub = scoreWord('flow', 'plexus-flow: the pipeline')!
    const seq = scoreWord('flw', 'plexus-flow: the pipeline')!
    expect(sub).toBeGreaterThan(seq)
  })

  test('exact prefix beats word-boundary beats mid-word', () => {
    const prefix = scoreWord('flow', 'flow control')!
    const boundary = scoreWord('flow', 'plexus flow')!
    const midword = scoreWord('flow', 'overflowing')!
    expect(prefix).toBeGreaterThan(boundary)
    expect(boundary).toBeGreaterThan(midword)
  })

  test('no match returns null', () => {
    expect(scoreWord('zzz', 'plexus-flow')).toBeNull()
    expect(scoreWord('', 'plexus-flow')).toBeNull()
  })

  test('subsequence requires every char in order', () => {
    expect(scoreWord('pfl', 'plexus-flow')).not.toBeNull()
    expect(scoreWord('lfp', 'plexus-flow')).toBeNull()
  })
})

describe('fuzzyScore', () => {
  test('multi-word AND: all words must match', () => {
    expect(fuzzyScore('plexus flow', 'PLEXUS-FLOW: how it flows')).not.toBeNull()
    expect(fuzzyScore('plexus zebra', 'PLEXUS-FLOW: how it flows')).toBeNull()
  })

  test('case-insensitive', () => {
    expect(fuzzyScore('FLOW', 'plexus-flow')).not.toBeNull()
    expect(fuzzyScore('flow', 'PLEXUS-FLOW')).not.toBeNull()
  })

  test('empty/whitespace query is no match', () => {
    expect(fuzzyScore('', 'anything')).toBeNull()
    expect(fuzzyScore('   ', 'anything')).toBeNull()
  })
})

describe('searchLoaded', () => {
  const corpus = [
    entry('aaaa1111-0000-0000-0000-000000000001', 'PLEXUS-FLOW: how it flows'),
    entry('aaaa1111-0000-0000-0000-000000000002', 'Workflow engine overhaul'),
    entry('aaaa1111-0000-0000-0000-000000000003', 'TE-14: global search'),
    entry('bbbb2222-0000-0000-0000-000000000004', 'Portfolio — registry'),
  ]

  test('ranks title matches, best first', () => {
    const r = searchLoaded(corpus, 'flow', 10)
    expect(r.map((x) => x.title)).toEqual([
      'PLEXUS-FLOW: how it flows',
      'Workflow engine overhaul',
    ])
    expect(r.every((x) => !x.remote)).toBe(true)
  })

  test('id prefix finds the facet and outranks title hits', () => {
    const r = searchLoaded(corpus, 'bbbb2222', 10)
    expect(r[0]!.title).toBe('Portfolio — registry')
  })

  test('respects the limit', () => {
    expect(searchLoaded(corpus, 'o', 2)).toHaveLength(2)
  })

  test('empty query yields nothing', () => {
    expect(searchLoaded(corpus, '  ', 10)).toEqual([])
  })
})

describe('mergeServerResults', () => {
  const loaded: RankedResult[] = [
    { ...entry('id-1', 'PLEXUS-FLOW'), score: 150, remote: false },
  ]

  test('dedupes ids already in the loaded tier', () => {
    const merged = mergeServerResults(
      loaded,
      [entry('id-1', 'PLEXUS-FLOW'), entry('id-2', 'Flow docs')],
      'flow',
      20,
    )
    expect(merged.map((m) => m.id)).toEqual(['id-1', 'id-2'])
    expect(merged[1]!.remote).toBe(true)
  })

  test('server hits rank by title fuzzy; body-only hits sink to the bottom', () => {
    const merged = mergeServerResults(
      [],
      [entry('body-only', 'Unrelated title'), entry('title-hit', 'flow control')],
      'flow',
      20,
    )
    expect(merged.map((m) => m.id)).toEqual(['title-hit', 'body-only'])
    expect(merged[1]!.score).toBe(0)
  })

  test('loaded results stay ahead of server hits and the cap holds', () => {
    const server = Array.from({ length: 30 }, (_, i) => entry(`s-${i}`, `flow ${i}`))
    const merged = mergeServerResults(loaded, server, 'flow', 10)
    expect(merged).toHaveLength(10)
    expect(merged[0]!.id).toBe('id-1')
  })
})

describe('grepPattern', () => {
  test('case-insensitive literal', () => {
    expect(grepPattern('flow')).toBe('(?i)flow')
  })

  test('escapes regex metacharacters', () => {
    expect(grepPattern('a.b(c)')).toBe('(?i)a\\.b\\(c\\)')
    expect(escapeRegExp('[]{}^$|?*+\\')).toBe(
      '\\[\\]\\{\\}\\^\\$\\|\\?\\*\\+\\\\',
    )
  })

  test('words join with .* so split titles still hit', () => {
    expect(grepPattern('plexus flow')).toBe('(?i)plexus.*flow')
  })
})

describe('pushRecent', () => {
  test('newest first, deduped by id', () => {
    let list = pushRecent([], { id: 'a', title: 'A' })
    list = pushRecent(list, { id: 'b', title: 'B' })
    list = pushRecent(list, { id: 'a', title: 'A' })
    expect(list.map((r) => r.id)).toEqual(['a', 'b'])
  })

  test('caps at the max', () => {
    let list = pushRecent([], { id: '0', title: 't' })
    for (let i = 1; i < RECENTS_MAX + 4; i++) {
      list = pushRecent(list, { id: String(i), title: 't' })
    }
    expect(list).toHaveLength(RECENTS_MAX)
    expect(list[0]!.id).toBe(String(RECENTS_MAX + 3))
  })

  test('an empty-title visit keeps the previous snapshot title', () => {
    let list = pushRecent([], { id: 'a', title: 'Named' })
    list = pushRecent(list, { id: 'a', title: '' })
    expect(list[0]!.title).toBe('Named')
  })
})
