// TE-26: unit tests for the pure Relationships grouping (core/relationships.ts).
// Every edge on the open facet, both directions, bucketed by kind. Run with
// `bun test`.

import { describe, expect, test } from 'bun:test'
import {
  relGroups,
  relCount,
  relKindLabel,
  relArrow,
  REL_KINDS,
} from '../src/core/relationships'
import type { DagEdge } from '../src/core/dag'

const edge = (fromId: string, toId: string, kind: string): DagEdge => ({ fromId, toId, kind })

const ME = 'me'

describe('relKindLabel', () => {
  test('title-cases each of the four kinds', () => {
    expect(relKindLabel('depends_on')).toBe('Depends on')
    expect(relKindLabel('blocks')).toBe('Blocks')
    expect(relKindLabel('relates_to')).toBe('Relates to')
    expect(relKindLabel('duplicates')).toBe('Duplicates')
  })
})

describe('relArrow', () => {
  test('→ for out, ← for in', () => {
    expect(relArrow('out')).toBe('→')
    expect(relArrow('in')).toBe('←')
  })
})

describe('relGroups', () => {
  test('splits each kind into outbound (fromId === me) and inbound', () => {
    const groups = relGroups(ME, [
      edge(ME, 'a', 'depends_on'), // out
      edge('b', ME, 'depends_on'), // in
      edge(ME, 'c', 'blocks'), // out
    ])
    const deps = groups.find((g) => g.kind === 'depends_on')!
    expect(deps.out.map((r) => r.otherId)).toEqual(['a'])
    expect(deps.in.map((r) => r.otherId)).toEqual(['b'])
    expect(deps.out[0]!.direction).toBe('out')
    expect(deps.in[0]!.direction).toBe('in')
    const blocks = groups.find((g) => g.kind === 'blocks')!
    expect(blocks.out.map((r) => r.otherId)).toEqual(['c'])
    expect(blocks.in).toEqual([])
  })

  test('covers all four kinds and both directions', () => {
    const groups = relGroups(ME, [
      edge(ME, 'a', 'depends_on'),
      edge('b', ME, 'blocks'),
      edge(ME, 'c', 'relates_to'),
      edge('d', ME, 'duplicates'),
    ])
    expect(groups.map((g) => g.kind)).toEqual([
      'depends_on',
      'blocks',
      'relates_to',
      'duplicates',
    ])
    expect(relCount(groups)).toBe(4)
  })

  test('drops self-edges and edges touching neither endpoint', () => {
    const groups = relGroups(ME, [
      edge(ME, ME, 'relates_to'), // self
      edge('x', 'y', 'blocks'), // unrelated
      edge(ME, 'a', 'depends_on'), // kept
    ])
    expect(relCount(groups)).toBe(1)
    expect(groups[0]!.kind).toBe('depends_on')
  })

  test('dedupes the same (kind, direction, otherId) triple', () => {
    const groups = relGroups(ME, [
      edge(ME, 'a', 'relates_to'),
      edge(ME, 'a', 'relates_to'),
    ])
    expect(relCount(groups)).toBe(1)
  })

  test('keeps the same endpoint when kind or direction differs', () => {
    const groups = relGroups(ME, [
      edge(ME, 'a', 'depends_on'), // out depends_on
      edge('a', ME, 'depends_on'), // in depends_on (distinct direction)
      edge(ME, 'a', 'blocks'), // out blocks (distinct kind)
    ])
    expect(relCount(groups)).toBe(3)
  })

  test('orders known kinds by REL_KINDS, unknown kinds last alphabetically', () => {
    const groups = relGroups(ME, [
      edge(ME, 'z', 'zeta'), // unknown
      edge(ME, 'd', 'duplicates'),
      edge(ME, 'a', 'depends_on'),
    ])
    expect(groups.map((g) => g.kind)).toEqual(['depends_on', 'duplicates', 'zeta'])
  })

  test('empty edge set yields no groups', () => {
    expect(relGroups(ME, [])).toEqual([])
    expect(relCount([])).toBe(0)
  })

  test('REL_KINDS is exactly the four trak kinds', () => {
    expect([...REL_KINDS]).toEqual(['depends_on', 'blocks', 'relates_to', 'duplicates'])
  })
})
