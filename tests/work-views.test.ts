// TE-23 work-views pure-predicate tests: Decisions / Active / Blocked /
// Needs-you, plus the readiness-badge subtree count. Run with `bun test`.

import { describe, expect, test } from 'bun:test'
import {
  toWorkItem,
  needsOf,
  urgentOf,
  isUrgent,
  isSpike,
  isOpenSpike,
  needsHuman,
  isDecision,
  needsYou,
  isActive,
  isPending,
  spikeBlockedIds,
  depBlockedIds,
  blockedIds,
  blockedItems,
  openSpikesInSubtree,
  subtreeOf,
  itemsForLens,
  hasArchivedAncestor,
  archivedAncestorHiddenIds,
  visibleInbox,
  type WorkItem,
} from '../src/core/work-views'
import type { DagEdge } from '../src/core/dag'
import type { Facet } from '../src/lib/trak/refs/types'

const item = (
  id: string,
  opts: {
    status?: string
    tags?: string[]
    needs?: string | null
    parentId?: string | null
    priority?: string | null
    urgent?: boolean
  } = {},
): WorkItem => ({
  id,
  title: id,
  status: opts.status ?? 'open',
  parentId: opts.parentId ?? null,
  tags: opts.tags ?? [],
  needs: opts.needs ?? null,
  priority: opts.priority ?? null,
  urgent: opts.urgent ?? false,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
})

const spike = (id: string, status: string, extra: { needs?: string; parentId?: string } = {}) =>
  item(id, { status, tags: ['spike'], needs: extra.needs ?? null, parentId: extra.parentId })

const dep = (from: string, to: string): DagEdge => ({ fromId: from, toId: to, kind: 'depends_on' })

// ─── meta projection ─────────────────────────────────────────────────────────

describe('needsOf / toWorkItem', () => {
  const facet = (meta: Record<string, unknown>): Facet => ({
    id: 'a',
    title: 'a',
    status: 'open',
    parentId: null,
    body: null,
    owner: 'ben',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    meta: meta as unknown as Facet['meta'],
  })

  test('reads a string meta.needs', () => {
    expect(needsOf(facet({ needs: 'human' }))).toBe('human')
  })
  test('null when absent / non-string', () => {
    expect(needsOf(facet({}))).toBeNull()
    expect(needsOf(facet({ needs: 42 }))).toBeNull()
    expect(needsOf(facet({ needs: '' }))).toBeNull()
  })
  test('toWorkItem pulls tags + needs out of meta', () => {
    const wi = toWorkItem(facet({ tags: ['spike'], needs: 'human', priority: 'urgent' }))
    expect(wi.tags).toEqual(['spike'])
    expect(wi.needs).toBe('human')
    expect(wi.priority).toBe('urgent')
  })
})

// ─── spike / decision semantics ───────────────────────────────────────────────

describe('isSpike / isOpenSpike', () => {
  test('spike is a TAG, case-insensitive', () => {
    expect(isSpike(item('a', { tags: ['Spike'] }))).toBe(true)
    expect(isSpike(item('a', { tags: ['build'] }))).toBe(false)
  })
  test('open spike = spike tag + status in {open, partial, active}', () => {
    expect(isOpenSpike(spike('a', 'open'))).toBe(true)
    expect(isOpenSpike(spike('a', 'partial'))).toBe(true)
    expect(isOpenSpike(spike('a', 'active'))).toBe(true)
  })
  test('terminal / shelf spikes are not open', () => {
    for (const st of ['done', 'superseded', 'canceled', 'pending', 'ready', 'archived', 'idea']) {
      expect(isOpenSpike(spike('a', st))).toBe(false)
    }
  })
  test('a non-spike open facet is not an open spike', () => {
    expect(isOpenSpike(item('a', { status: 'open', tags: ['build'] }))).toBe(false)
  })
})

describe('needsHuman / needsYou', () => {
  test('needsHuman reads meta.needs == human', () => {
    expect(needsHuman(item('a', { needs: 'human' }))).toBe(true)
    expect(needsHuman(item('a', { needs: 'machine' }))).toBe(false)
    expect(needsHuman(item('a'))).toBe(false)
  })
  test('needsYou narrows decisions to human-needed open spikes', () => {
    expect(needsYou(spike('a', 'open', { needs: 'human' }))).toBe(true)
    expect(needsYou(spike('a', 'open'))).toBe(false) // open spike, no needs
    expect(needsYou(item('a', { status: 'open', needs: 'human', tags: ['build'] }))).toBe(false) // not a spike
  })
})

// ─── lens predicates ──────────────────────────────────────────────────────────

describe('isDecision / isActive / isPending', () => {
  test('decision == open spike', () => {
    expect(isDecision(spike('a', 'partial'))).toBe(true)
    expect(isDecision(spike('a', 'done'))).toBe(false)
    expect(isDecision(item('a', { status: 'active' }))).toBe(false) // active non-spike
  })
  test('active == status active, any kind', () => {
    expect(isActive(item('a', { status: 'active' }))).toBe(true)
    expect(isActive(item('a', { status: 'active', tags: ['build'] }))).toBe(true)
    expect(isActive(item('a', { status: 'open' }))).toBe(false)
  })
  test('pending == status pending', () => {
    expect(isPending(item('a', { status: 'pending' }))).toBe(true)
    expect(isPending(item('a', { status: 'open' }))).toBe(false)
  })
})

// ─── urgent lens (TE-27) ───────────────────────────────────────────────────────

describe('urgentOf / isUrgent', () => {
  const facet = (meta: Record<string, unknown>): Facet => ({
    id: 'u',
    title: 'u',
    status: 'open',
    parentId: null,
    body: null,
    owner: 'ben',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    meta: meta as unknown as Facet['meta'],
  })

  test('urgentOf reads meta.urgent === true defensively', () => {
    expect(urgentOf(facet({ urgent: true }))).toBe(true)
    expect(urgentOf(facet({ urgent: false }))).toBe(false)
    expect(urgentOf(facet({}))).toBe(false)
    // truthy-but-not-true values do NOT count (literal boolean only)
    expect(urgentOf(facet({ urgent: 'true' }))).toBe(false)
    expect(urgentOf(facet({ urgent: 1 }))).toBe(false)
  })

  test('toWorkItem projects meta.urgent', () => {
    expect(toWorkItem(facet({ urgent: true })).urgent).toBe(true)
    expect(toWorkItem(facet({})).urgent).toBe(false)
  })

  test('urgent when meta.urgent flag is set (primary), any status', () => {
    expect(isUrgent(item('a', { urgent: true }))).toBe(true)
    expect(isUrgent(item('a', { urgent: true, status: 'done' }))).toBe(true)
  })

  test('urgent when priority is high/critical (case-insensitive)', () => {
    expect(isUrgent(item('a', { priority: 'high' }))).toBe(true)
    expect(isUrgent(item('a', { priority: 'critical' }))).toBe(true)
    expect(isUrgent(item('a', { priority: 'CRITICAL' }))).toBe(true)
  })

  test('not urgent without the flag or a high/critical priority', () => {
    expect(isUrgent(item('a'))).toBe(false)
    expect(isUrgent(item('a', { priority: 'low' }))).toBe(false)
    expect(isUrgent(item('a', { priority: 'medium' }))).toBe(false)
    expect(isUrgent(item('a', { urgent: false }))).toBe(false)
  })
})

// ─── blocked: spike-in-subtree ────────────────────────────────────────────────

describe('spikeBlockedIds', () => {
  test('an open spike blocks every ancestor', () => {
    // root -> epic -> ticket -> spike(open)
    const items = [
      item('root'),
      item('epic', { parentId: 'root' }),
      item('ticket', { parentId: 'epic' }),
      spike('sp', 'open', { parentId: 'ticket' }),
    ]
    const blocked = spikeBlockedIds(items)
    expect([...blocked].sort()).toEqual(['epic', 'root', 'ticket'])
    expect(blocked.has('sp')).toBe(false) // the spike itself is not "blocked"
  })
  test('a DONE spike blocks nobody', () => {
    const items = [item('epic'), spike('sp', 'done', { parentId: 'epic' })]
    expect(spikeBlockedIds(items).size).toBe(0)
  })
  test('cycle-safe', () => {
    const items = [
      item('a', { parentId: 'b' }),
      item('b', { parentId: 'a' }),
      spike('sp', 'open', { parentId: 'a' }),
    ]
    expect(() => spikeBlockedIds(items)).not.toThrow()
  })
})

// ─── blocked: depends_on ───────────────────────────────────────────────────────

describe('depBlockedIds', () => {
  const items = [
    item('x', { status: 'open' }),
    item('dep-active', { status: 'active' }),
    item('dep-done', { status: 'done' }),
  ]
  test('unsatisfied dep (target not terminal) blocks', () => {
    expect(depBlockedIds(items, [dep('x', 'dep-active')]).has('x')).toBe(true)
  })
  test('satisfied dep (target done) does not block', () => {
    expect(depBlockedIds(items, [dep('x', 'dep-done')]).has('x')).toBe(false)
  })
  test('active dep STILL blocks (only terminal resolves)', () => {
    expect(depBlockedIds(items, [dep('x', 'dep-active')]).has('x')).toBe(true)
  })
  test('dep on an unknown target does not assert a false block', () => {
    expect(depBlockedIds(items, [dep('x', 'ghost')]).has('x')).toBe(false)
  })
  test('non-depends_on edges ignored', () => {
    expect(depBlockedIds(items, [{ fromId: 'x', toId: 'dep-active', kind: 'relates_to' }]).size).toBe(0)
  })
})

describe('blockedIds / blockedItems union', () => {
  test('union of spike-subtree and depends_on blocks', () => {
    const items = [
      item('epic'),
      spike('sp', 'open', { parentId: 'epic' }), // blocks epic via subtree
      item('t', { status: 'open' }),
      item('prereq', { status: 'active' }),
    ]
    const edges = [dep('t', 'prereq')] // blocks t via depends_on
    const ids = blockedIds(items, edges)
    expect(ids.has('epic')).toBe(true)
    expect(ids.has('t')).toBe(true)
  })
  test('blockedItems excludes terminal/archived rows', () => {
    const items = [
      item('epic', { status: 'done' }), // done — even if blocked, not surfaced
      spike('sp', 'open', { parentId: 'epic' }),
      item('arch', { status: 'archived', parentId: 'epic' }),
    ]
    const rows = blockedItems(items, [])
    expect(rows.map((r) => r.id)).not.toContain('epic')
    expect(rows.map((r) => r.id)).not.toContain('arch')
  })
})

// ─── readiness badge ───────────────────────────────────────────────────────────

describe('openSpikesInSubtree (readiness badge)', () => {
  const items = [
    item('node'),
    item('child', { parentId: 'node' }),
    spike('s1', 'open', { parentId: 'child' }),
    spike('s2', 'partial', { parentId: 'node' }),
    spike('s3', 'done', { parentId: 'node' }), // resolved — not counted
    item('outside'),
    spike('s4', 'open', { parentId: 'outside' }), // different subtree
  ]
  test('counts open/partial spikes anywhere beneath the node', () => {
    expect(openSpikesInSubtree('node', items)).toBe(2)
  })
  test('excludes resolved spikes and other subtrees', () => {
    expect(openSpikesInSubtree('outside', items)).toBe(1)
    expect(openSpikesInSubtree('child', items)).toBe(1)
  })
  test('zero when no open spikes beneath', () => {
    expect(openSpikesInSubtree('child', [item('child'), spike('s', 'done', { parentId: 'child' })])).toBe(0)
  })
})

describe('subtreeOf', () => {
  test('descendants only, root excluded, cycle-safe', () => {
    const items = [item('a'), item('b', { parentId: 'a' }), item('c', { parentId: 'b' })]
    const byParent = new Map<string | null, WorkItem[]>()
    for (const it of items) {
      const arr = byParent.get(it.parentId) ?? []
      arr.push(it)
      byParent.set(it.parentId, arr)
    }
    expect(subtreeOf('a', byParent).map((i) => i.id).sort()).toEqual(['b', 'c'])
  })
})

// ─── archived-ancestor hide (TE-30) ────────────────────────────────────────────

describe('hasArchivedAncestor', () => {
  const byId = (items: WorkItem[]) => {
    const m = new Map<string, { parentId: string | null; status: string }>()
    for (const it of items) m.set(it.id, { parentId: it.parentId, status: it.status })
    return m
  }

  test('self-archived → true', () => {
    const m = byId([item('a', { status: 'archived' })])
    expect(hasArchivedAncestor('a', m)).toBe(true)
  })

  test('archived parent hides an active child', () => {
    const m = byId([
      item('parent', { status: 'archived' }),
      item('child', { status: 'active', parentId: 'parent' }),
    ])
    expect(hasArchivedAncestor('child', m)).toBe(true)
  })

  test('archived GRANDPARENT hides an active grandchild', () => {
    // grandparent(archived) -> parent(active) -> child(pending)
    const m = byId([
      item('gp', { status: 'archived' }),
      item('p', { status: 'active', parentId: 'gp' }),
      item('c', { status: 'pending', parentId: 'p' }),
    ])
    expect(hasArchivedAncestor('c', m)).toBe(true)
    expect(hasArchivedAncestor('p', m)).toBe(true)
  })

  test('a fully clean chain → shown (false)', () => {
    const m = byId([
      item('root', { status: 'active' }),
      item('mid', { status: 'pending', parentId: 'root' }),
      item('leaf', { status: 'open', parentId: 'mid' }),
    ])
    expect(hasArchivedAncestor('leaf', m)).toBe(false)
    expect(hasArchivedAncestor('mid', m)).toBe(false)
    expect(hasArchivedAncestor('root', m)).toBe(false)
  })

  test('parent leaving the known set asserts nothing (false)', () => {
    // child points at a parent we never gathered — don't fabricate a hide.
    const m = byId([item('child', { status: 'active', parentId: 'ghost' })])
    expect(hasArchivedAncestor('child', m)).toBe(false)
  })

  test('cycle-safe: a parent loop terminates without throwing', () => {
    // a -> b -> a, none archived
    const m = byId([
      item('a', { status: 'active', parentId: 'b' }),
      item('b', { status: 'active', parentId: 'a' }),
    ])
    expect(() => hasArchivedAncestor('a', m)).not.toThrow()
    expect(hasArchivedAncestor('a', m)).toBe(false)
  })

  test('cycle-safe: an archived node in the loop is still detected', () => {
    const m = byId([
      item('a', { status: 'active', parentId: 'b' }),
      item('b', { status: 'archived', parentId: 'a' }),
    ])
    expect(hasArchivedAncestor('a', m)).toBe(true)
  })
})

describe('archivedAncestorHiddenIds / visibleInbox', () => {
  // gp(archived) -> p(active) -> c(pending); plus a clean sibling tree.
  const items = [
    item('gp', { status: 'archived' }),
    item('p', { status: 'active', parentId: 'gp' }),
    item('c', { status: 'pending', parentId: 'p' }),
    item('clean-root', { status: 'active' }),
    item('clean-leaf', { status: 'open', parentId: 'clean-root' }),
  ]

  test('hidden set = the archived node and its whole subtree', () => {
    expect([...archivedAncestorHiddenIds(items)].sort()).toEqual(['c', 'gp', 'p'])
  })

  test('visibleInbox drops the archived subtree, keeps the clean tree (order preserved)', () => {
    expect(visibleInbox(items).map((i) => i.id)).toEqual(['clean-root', 'clean-leaf'])
  })

  test('no archived nodes → everything visible (no copy churn assertion)', () => {
    const clean = [item('a', { status: 'active' }), item('b', { status: 'open', parentId: 'a' })]
    expect(visibleInbox(clean).map((i) => i.id)).toEqual(['a', 'b'])
  })
})

// ─── lens dispatch ────────────────────────────────────────────────────────────

describe('itemsForLens', () => {
  const items = [
    spike('d-open', 'open'),
    spike('d-human', 'open', { needs: 'human' }),
    spike('d-done', 'done'),
    item('act', { status: 'active' }),
    item('pend', { status: 'pending' }),
    item('t', { status: 'open' }),
    item('prereq', { status: 'active' }),
    item('urg-flag', { status: 'open', urgent: true }),
    item('urg-prio', { status: 'open', priority: 'critical' }),
  ]
  const edges = [dep('t', 'prereq')]

  test('urgent = flagged or high/critical priority', () => {
    expect(itemsForLens('urgent', items, edges).map((i) => i.id).sort()).toEqual([
      'urg-flag',
      'urg-prio',
    ])
  })
  test('decisions = open spikes', () => {
    expect(itemsForLens('decisions', items, edges).map((i) => i.id).sort()).toEqual([
      'd-human',
      'd-open',
    ])
  })
  test('decisions + needsYou narrows to human', () => {
    expect(
      itemsForLens('decisions', items, edges, { needsYou: true }).map((i) => i.id),
    ).toEqual(['d-human'])
  })
  test('active = status active', () => {
    expect(itemsForLens('active', items, edges).map((i) => i.id)).toEqual(['act', 'prereq'])
  })
  test('pending = status pending', () => {
    expect(itemsForLens('pending', items, edges).map((i) => i.id)).toEqual(['pend'])
  })
  test('blocked = depends_on or spike-subtree blocked', () => {
    expect(itemsForLens('blocked', items, edges).map((i) => i.id)).toContain('t')
  })
})
