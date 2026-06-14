// TE-22: editable facet state — unit tests for the state ladder that drives
// the status-chip dropdown, plus the `idea` rung folding into the pastel
// status groups. Run with `bun test`.

import { describe, expect, test } from 'bun:test'
import { STATE_LADDER, isLadderState, statusGroup } from '../src/core/dossier'

describe('STATE_LADDER', () => {
  test('is the full ordered ladder incl. the new `idea` rung', () => {
    expect([...STATE_LADDER]).toEqual([
      'idea',
      'open',
      'ready',
      'active',
      'in-review',
      'done',
      'archived',
    ])
  })

  test('`idea` is the lowest rung (below `open`)', () => {
    expect(STATE_LADDER[0]).toBe('idea')
    expect(STATE_LADDER.indexOf('idea')).toBeLessThan(STATE_LADDER.indexOf('open'))
  })

  test('has no duplicate states', () => {
    expect(new Set(STATE_LADDER).size).toBe(STATE_LADDER.length)
  })
})

describe('isLadderState', () => {
  test('accepts every ladder state, case-insensitively', () => {
    for (const s of STATE_LADDER) {
      expect(isLadderState(s)).toBe(true)
      expect(isLadderState(s.toUpperCase())).toBe(true)
    }
  })

  test('rejects unknown statuses', () => {
    expect(isLadderState('whatever')).toBe(false)
    expect(isLadderState('')).toBe(false)
  })
})

describe('statusGroup folds the ladder', () => {
  test('idea reads as queued (pre-actionable)', () => {
    expect(statusGroup('idea')).toBe('queued')
    expect(statusGroup('IDEA')).toBe('queued')
  })

  test('in-review reads as active (work in flight)', () => {
    expect(statusGroup('in-review')).toBe('active')
    expect(statusGroup('in_review')).toBe('active')
  })

  test('every ladder state maps to a defined pastel group', () => {
    const groups = new Set(['active', 'queued', 'done', 'closed', 'partial'])
    for (const s of STATE_LADDER) {
      expect(groups.has(statusGroup(s))).toBe(true)
    }
  })
})
