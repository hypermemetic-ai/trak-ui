// Unit tests for the pure root-discovery logic (TE-11: every non-archived
// root first-class). Run with `bun test`.

import { describe, expect, test } from 'bun:test'
import {
  liveRoots,
  pickWorkloadRootId,
  orderRoots,
  type RootSummary,
} from '../src/core/roots'

const r = (id: string, title: string, status = 'active', childCount = 0): RootSummary => ({
  id,
  title,
  status,
  childCount,
})

describe('liveRoots', () => {
  test('archived roots are excluded (case-insensitive); everything else passes', () => {
    const all = [
      r('w', 'Workload'),
      r('s', 'Plexus — spec registry', 'partial'),
      r('a1', 'gitvm', 'archived'),
      r('a2', 'mneme', 'ARCHIVED'),
      r('p', 'Portfolio', 'active'),
    ]
    expect(liveRoots(all).map((x) => x.id)).toEqual(['w', 's', 'p'])
  })

  test('empty in, empty out', () => {
    expect(liveRoots([])).toEqual([])
  })
})

describe('pickWorkloadRootId', () => {
  test('exact "Workload" title wins', () => {
    expect(
      pickWorkloadRootId([r('a', 'Workload — old', 'active'), r('w', 'Workload')]),
    ).toBe('w')
  })

  test('prefix match when no exact title', () => {
    expect(pickWorkloadRootId([r('p', 'Portfolio'), r('w', 'Workload v2')])).toBe('w')
  })

  test('null when nothing matches', () => {
    expect(pickWorkloadRootId([r('p', 'Portfolio'), r('s', 'Spec registry')])).toBeNull()
  })
})

describe('orderRoots', () => {
  test('Workload first, the rest in stable title order', () => {
    const live = [
      r('p', 'Portfolio — application & service registry'),
      r('w', 'Workload'),
      r('s', 'Plexus — spec registry for plexus-rpc', 'partial'),
    ]
    expect(orderRoots(live, 'w').map((x) => x.id)).toEqual(['w', 's', 'p'])
  })

  test('unknown workload id leaves a pure title order', () => {
    const live = [r('b', 'Bravo'), r('a', 'Alpha')]
    expect(orderRoots(live, 'nope').map((x) => x.id)).toEqual(['a', 'b'])
    expect(orderRoots(live, null).map((x) => x.id)).toEqual(['a', 'b'])
  })
})
