// Reactive wrapper around the pure work-views logic (core/work-views.ts).
//
// Replaces the pending-count inbox-store as the data source for the work
// surface. Runs the SAME tenant-wide grep the old inbox + the spawned lane
// run (`conn.facet.grep('.', null, null)`) but across ALL statuses, projects
// to WorkItems, and exposes:
//   * the active lens + the Decisions "needs you" sub-filter (session-local),
//   * per-lens counts (drive the switcher pills + the nav badge),
//   * the filtered rows for the active lens,
//   * depends_on edges (gathered lazily in the background) for the Blocked
//     lens + the readiness badge.
//
// Reads are anonymous-tolerant on trak; auth-required failures route through
// the shared SessionStore exactly like every other read (a parked load
// replays after re-login). Edge gathering reuses a bounded worker pool, the
// same shape as spawned-store / workload-store.

import { createSignal, createMemo, type Accessor } from 'solid-js'
import type { TrakConnection } from './connection'
import type { SessionStore } from './session'
import type { Edge, Facet, TrakEvent } from '../lib/trak/refs/types'
import type { DagEdge } from './dag'
import {
  toWorkItem,
  itemsForLens,
  isDecision,
  needsYou,
  isActive,
  isPending,
  isUrgent,
  blockedItems,
  visibleInbox,
  type WorkItem,
  type WorkLens,
} from './work-views'
import { isTerminalStatus } from './dag'

/** Live work = not terminal, not archived. depends_on edges only matter when
 *  they originate from a facet that could be a Blocked row, so the edge gather
 *  is scoped to these (the tenant grep is ~1.7k facets, mostly archived; this
 *  keeps the links() fan-out to the few hundred live ones). */
function isLive(it: WorkItem): boolean {
  const s = it.status.toLowerCase()
  return !isTerminalStatus(it.status) && s !== 'archived'
}

/** Bounded-concurrency map (mirrors spawned-store/workload-store pools). */
async function pool<T>(items: readonly T[], size: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!
      await run(item)
    }
  })
  await Promise.all(workers)
}

export interface WorkViewsCounts {
  decisions: number
  active: number
  blocked: number
  pending: number
  urgent: number
  /** Decisions narrowed to needs == human (the sub-filter's own count). */
  needsYou: number
}

export interface WorkViewsStore {
  loading: Accessor<boolean>
  loadError: Accessor<string | null>
  /** A depends_on edge gather is in flight (rows already painted). */
  edgesLoading: Accessor<boolean>

  /** Every projected WorkItem (all statuses). */
  items: Accessor<WorkItem[]>
  /** depends_on edges across the work set (lazy; empty until gathered). */
  edges: Accessor<DagEdge[]>

  lens: Accessor<WorkLens>
  setLens: (l: WorkLens) => void
  /** Decisions "needs you" sub-filter toggle. */
  needsYouOnly: Accessor<boolean>
  setNeedsYouOnly: (v: boolean) => void

  /** Per-lens counts (switcher pills + nav badge). */
  counts: Accessor<WorkViewsCounts>
  /** The rows for the active lens (honoring the needs-you sub-filter). */
  rows: Accessor<WorkItem[]>

  refresh: () => Promise<void>
}

export interface WorkViewsStoreOptions {
  /** Default lens (Decisions per the spec). */
  initialLens?: WorkLens
}

export function createWorkViewsStore(
  conn: TrakConnection,
  session: SessionStore,
  opts: WorkViewsStoreOptions = {},
): WorkViewsStore {
  const [loading, setLoading] = createSignal(false)
  const [loadError, setLoadError] = createSignal<string | null>(null)
  const [edgesLoading, setEdgesLoading] = createSignal(false)
  const [items, setItems] = createSignal<WorkItem[]>([])
  const [edges, setEdges] = createSignal<DagEdge[]>([])
  const [lens, setLens] = createSignal<WorkLens>(opts.initialLens ?? 'decisions')
  const [needsYouOnly, setNeedsYouOnly] = createSignal(false)

  // The inbox set with archived-ancestor facets removed (TE-30). A facet whose
  // own status isn't archived but whose ANCESTOR is archived is effectively
  // archived clutter — drop it from EVERY lens (counts + rows) by filtering the
  // gathered set ONCE here, before any lens predicate runs. The raw items()
  // signal still backs the edge gather (isLive already excludes archived).
  const visibleItems = createMemo<WorkItem[]>(() => visibleInbox(items()))

  const counts = createMemo<WorkViewsCounts>(() => {
    const all = visibleItems()
    const e = edges()
    return {
      decisions: all.filter(isDecision).length,
      active: all.filter(isActive).length,
      pending: all.filter(isPending).length,
      urgent: all.filter(isUrgent).length,
      blocked: blockedItems(all, e).length,
      needsYou: all.filter(needsYou).length,
    }
  })

  const rows = createMemo<WorkItem[]>(() =>
    itemsForLens(lens(), visibleItems(), edges(), { needsYou: needsYouOnly() }),
  )

  // Gather depends_on edges across the work set. The Blocked lens + the
  // readiness badge depend on these. We only need depends_on, so fetch each
  // facet's outgoing links and keep the depends_on edges (same pool shape as
  // spawned-store#gatherEdges). Runs in the background; the Blocked count and
  // rows re-derive reactively as edges land.
  const gatherEdges = async (work: readonly WorkItem[]): Promise<void> => {
    if (work.length === 0) {
      setEdges([])
      return
    }
    setEdgesLoading(true)
    try {
      const found: DagEdge[] = []
      const seen = new Set<string>()
      await pool(work, 8, async (it) => {
        try {
          for await (const ev of conn.facet.links(it.id, 'outgoing', 'depends_on') as AsyncGenerator<TrakEvent>) {
            if (ev.type === 'link_detail' || ev.type === 'link_created') {
              const e = ev.edge as Edge
              if (e.kind !== 'depends_on' || e.fromId === e.toId) continue
              const key = `${e.fromId}|${e.toId}`
              if (seen.has(key)) continue
              seen.add(key)
              found.push({ fromId: e.fromId, toId: e.toId, kind: e.kind })
            }
          }
        } catch {
          // Per-facet links() failure is non-fatal — the rest still wire up.
        }
      })
      setEdges(found)
    } finally {
      setEdgesLoading(false)
    }
  }

  const refresh = async (): Promise<void> => {
    setLoading(true)
    setLoadError(null)
    setEdges([])
    try {
      // One tenant-wide grep across ALL statuses (status null) — same shape as
      // the old inbox load + the spawned gather, unfiltered so every status
      // (active/open/partial/pending…) is in scope for the lenses.
      const facets: Facet[] = []
      for await (const ev of conn.facet.grep('.', null, null) as AsyncGenerator<TrakEvent>) {
        if (ev.type === 'search_result') facets.push(ev.facet)
      }
      const work = facets.map(toWorkItem)
      setItems(work)
      // Fan the edge gather out in the background — rows paint immediately;
      // the Blocked lens fills in as links() returns. Scoped to live work
      // (archived/done facets can't be Blocked rows, so their outgoing deps
      // never matter — this cuts the fan-out from ~1.7k to a few hundred).
      void gatherEdges(work.filter(isLive))
    } catch (err) {
      if (session.intercept(err)) return
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  // Kick off the initial load so the nav badge has counts shortly after login.
  void refresh()

  return {
    loading,
    loadError,
    edgesLoading,
    items,
    edges,
    lens,
    setLens,
    needsYouOnly,
    setNeedsYouOnly,
    counts,
    rows,
    refresh,
  }
}
