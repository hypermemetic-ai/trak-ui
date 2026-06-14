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

  // TE-21: with no live "Workload" root, fall back to a sensible live root
  // (the first of orderRoots — i.e. stable title order) so the app still
  // opens instead of looping on "discovering the Workload root…".
  test('falls back to a live root when no Workload title (stable title order)', () => {
    // Portfolio < Spec registry alphabetically, so orderRoots(.., null) heads
    // with Portfolio — the deterministic fallback pick.
    expect(pickWorkloadRootId([r('s', 'Spec registry'), r('p', 'Portfolio')])).toBe('p')
  })

  test('fallback still prefers Workload when it is live (no regression)', () => {
    expect(
      pickWorkloadRootId([r('p', 'Portfolio'), r('w', 'Workload'), r('s', 'Spec registry')]),
    ).toBe('w')
  })

  test('null only when there are no live roots at all', () => {
    expect(pickWorkloadRootId([])).toBeNull()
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
