// Reactive wrapper around the pure inbox logic (core/inbox.ts).
//
// Owns: the pending set, ancestry resolution, filter/sort state, per-row
// approve state (optimistic), bulk-approve progress, and the write-permission
// hint. Created once per connection by App so the nav badge knows the queue
// size without the inbox destination ever being opened.
//
// Resurrected from the approval-inbox epic (c2c52a5 / pre-dag-rebuild) with
// two integrations into the current app:
//   * every approve routes auth-required failures through the SHARED
//     SessionStore (the app-level session-expired banner + retry queue), the
//     same interceptor every other write uses — a parked approve replays
//     after re-login without re-clicking;
//   * facet_updated events from approves flow to an optional callback so the
//     DAG store's copy of the facet flips pending -> ready in place.

import { createSignal, createMemo, type Accessor } from 'solid-js'
import type { TrakConnection } from './connection'
import type { SessionStore } from './session'
import { errorFromTrakEvent } from './session'
import type { Facet, TrakEvent } from '../lib/trak/refs/types'
import { extractData } from '../lib/trak/rpc'
import {
  resolveAncestry,
  buildItems,
  sortItems,
  filterItems,
  groupItemsUnder,
  orderByDependency,
  pendingSubtreeOf,
  collectTags,
  isUrgentPriority,
  splitUrgent,
  type AncestryNode,
  type PendingItem,
  type InboxGroup,
  type SortOrder,
} from './inbox'
import type { DagEdge } from './dag'

/** Per-row approval lifecycle. */
export type RowState =
  | { kind: 'idle' }
  | { kind: 'approving' }
  | { kind: 'approved' }
  | { kind: 'error'; message: string }

/** Per-row urgent-toggle lifecycle (TE-5). Separate from RowState so a
 *  failed promotion never collides with the approve machinery. */
export type UrgentState =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'error'; message: string }

export interface BulkProgress {
  /** The group/parent id the bulk run was started from. */
  scopeId: string
  done: number
  total: number
  failures: string[]
}

export interface LoadStats {
  pendingFacets: number
  ancestorFetches: number
  ms: number
}

export interface InboxStoreOptions {
  /** Approves yield facet_updated — forward so other stores stay in sync. */
  onFacetUpdated?: (f: Facet) => void
  /** Group one level BELOW this root (the Workload super-root) instead of
   *  at the absolute root — see groupItemsUnder. */
  splitRootId?: Accessor<string | null>
  /** Title lookup for sub-root group ids (epics live in the DAG store). */
  titleOf?: (id: string) => string | undefined
  /** depends_on edges (the DAG store already loads them) — items inside a
   *  group order dependency-first (TE-6); absent/empty keeps date order. */
  edges?: Accessor<readonly DagEdge[]>
}

export interface InboxStore {
  loading: Accessor<boolean>
  loadError: Accessor<string | null>
  loadStats: Accessor<LoadStats | null>

  /** All loaded items (including ones approved this session). */
  items: Accessor<PendingItem[]>
  /** Count of still-pending items — drives the nav badge. */
  pendingCount: Accessor<number>
  /** Count of still-pending URGENT items — the badge's urgent suffix. */
  urgentCount: Accessor<number>
  /** Filtered + sorted urgent items — the pinned URGENT section at the very
   *  top of the inbox (these are EXCLUDED from `groups`). */
  urgentItems: Accessor<PendingItem[]>
  /** Filtered + sorted + grouped view of the loaded NON-urgent items. */
  groups: Accessor<InboxGroup[]>
  /** Distinct tags across the full pending set (filter dropdown options). */
  tags: Accessor<string[]>

  textFilter: Accessor<string>
  setTextFilter: (q: string) => void
  tagFilter: Accessor<string>
  setTagFilter: (t: string) => void
  sort: Accessor<SortOrder>
  setSort: (s: SortOrder) => void

  rowState: (id: string) => RowState
  /** Non-null when the backend rejected a write for permission reasons —
   *  approve buttons disable with this hint instead of silently failing.
   *  (Auth-EXPIRY is not this: that goes to the session banner.) */
  writeDenied: Accessor<string | null>
  bulkProgress: Accessor<BulkProgress | null>

  /** Pending facets an approve-subtree on `id` would flip (for confirms). */
  subtreeOf: (id: string) => PendingItem[]

  approve: (id: string) => Promise<boolean>
  approveSubtree: (id: string) => Promise<void>
  /** Promote / clear urgent on one facet (TE-5): `facet.update {id,
   *  priority}` with "urgent" or "" (the backend's clear). Optimistic; the
   *  facet_updated echo flows to onFacetUpdated so the DAG stays in sync.
   *  Resolves true when the write landed. */
  setUrgent: (id: string, urgent: boolean) => Promise<boolean>
  urgentState: (id: string) => UrgentState
  refresh: () => Promise<void>
}

const PERMISSION_RE = /forbidden|unauthoriz|permission|denied|not allowed|requires .*role/i

export function createInboxStore(
  conn: TrakConnection,
  session: SessionStore,
  opts: InboxStoreOptions = {},
): InboxStore {
  const [loading, setLoading] = createSignal(false)
  const [loadError, setLoadError] = createSignal<string | null>(null)
  const [loadStats, setLoadStats] = createSignal<LoadStats | null>(null)
  const [items, setItems] = createSignal<PendingItem[]>([])
  const [rowStates, setRowStates] = createSignal<Map<string, RowState>>(new Map())
  const [writeDenied, setWriteDenied] = createSignal<string | null>(null)
  const [bulkProgress, setBulkProgress] = createSignal<BulkProgress | null>(null)
  const [textFilter, setTextFilter] = createSignal('')
  const [tagFilter, setTagFilter] = createSignal('')
  const [sort, setSort] = createSignal<SortOrder>('newest')

  const rowState = (id: string): RowState => rowStates().get(id) ?? { kind: 'idle' }

  const setRowState = (id: string, st: RowState): void => {
    setRowStates((prev) => {
      const next = new Map(prev)
      next.set(id, st)
      return next
    })
  }

  /** Items not yet approved this session. */
  const livePending = createMemo(() =>
    items().filter((it) => rowStates().get(it.id)?.kind !== 'approved'),
  )

  const pendingCount = createMemo(() => livePending().length)
  const urgentCount = createMemo(
    () => livePending().filter((it) => isUrgentPriority(it.priority)).length,
  )
  const tags = createMemo(() => collectTags(items()))

  const visibleSplit = createMemo(() => {
    // Filter on the FULL item list (approved rows stay visible, struck
    // through, until the next refresh) but order/group by the live sort.
    // Urgent items split out into the pinned section (TE-5).
    const visible = filterItems(items(), textFilter(), tagFilter())
    return splitUrgent(sortItems(visible, sort()))
  })

  const urgentItems = createMemo<PendingItem[]>(() => visibleSplit().urgent)

  const groups = createMemo<InboxGroup[]>(() => {
    const gs = groupItemsUnder(
      visibleSplit().rest,
      opts.splitRootId?.() ?? null,
      opts.titleOf ?? (() => undefined),
    )
    // Dependency-first inside each group (TE-6); the urgent/date sort is
    // the in-rank tiebreak. No edges loaded (yet) = date order unchanged.
    const edges = opts.edges?.() ?? []
    if (edges.length === 0) return gs
    return gs.map((g) => ({ ...g, items: orderByDependency(g.items, edges) }))
  })

  const subtreeOf = (id: string): PendingItem[] => pendingSubtreeOf(livePending(), id)

  /** facet.get → AncestryNode (null when unreadable/missing). */
  const fetchNode = async (id: string): Promise<AncestryNode | null> => {
    for await (const ev of conn.facet.get(id) as AsyncGenerator<TrakEvent>) {
      if (ev.type === 'facet_detail') {
        return { id: ev.facet.id, title: ev.facet.title, parentId: ev.facet.parentId }
      }
      if (ev.type === 'error') return null
    }
    return null
  }

  const refresh = async (): Promise<void> => {
    setLoading(true)
    setLoadError(null)
    const t0 = performance.now()
    try {
      // One RPC for the whole pending set (see core/inbox.ts header).
      const facets: Facet[] = []
      for await (const ev of conn.facet.grep('.', null, 'pending') as AsyncGenerator<TrakEvent>) {
        if (ev.type === 'search_result' && ev.facet.status === 'pending') {
          facets.push(ev.facet)
        }
      }
      const nodes: AncestryNode[] = facets.map((f) => ({
        id: f.id,
        title: f.title,
        parentId: f.parentId,
      }))
      const { byId, fetches } = await resolveAncestry(nodes, fetchNode)
      setItems(buildItems(facets, byId))
      setRowStates(new Map())
      const stats: LoadStats = {
        pendingFacets: facets.length,
        ancestorFetches: fetches,
        ms: Math.round(performance.now() - t0),
      }
      setLoadStats(stats)
      // eslint-disable-next-line no-console
      console.log(
        '[trak/inbox]',
        stats.pendingFacets,
        'pending facets,',
        stats.ancestorFetches,
        'ancestor fetches (RPCs) in',
        stats.ms,
        'ms',
      )
    } catch (err) {
      // Reads are anonymous-tolerant on trak; intercept is a backstop so a
      // raw auth string never lands in the inbox banner.
      if (session.intercept(err)) return
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  /**
   * Flip one facet pending → ready. Optimistic: the row shows "ready"
   * immediately. Failures fan out by kind:
   *   * auth-required → the gesture parks on the session queue (banner up,
   *     row shows "approving"), replays after re-login;
   *   * permission   → error row + the writeDenied hint disables approves;
   *   * anything else → error row with retry.
   */
  const approve = async (id: string): Promise<boolean> => {
    if (rowState(id).kind === 'approved') return true
    setRowState(id, { kind: 'approved' }) // optimistic
    const attempt = async (): Promise<void> => {
      try {
        for await (const ev of conn.facet.update(id, null, 'ready', null) as AsyncGenerator<TrakEvent>) {
          if (ev.type === 'facet_updated') opts.onFacetUpdated?.(ev.facet)
          if (ev.type === 'error') throw errorFromTrakEvent(ev)
        }
        setRowState(id, { kind: 'approved' })
      } catch (err) {
        if (session.intercept(err, attempt)) {
          // Parked for replay — be honest in the row until it lands.
          setRowState(id, { kind: 'approving' })
          return
        }
        const msg = err instanceof Error ? err.message : String(err)
        setRowState(id, { kind: 'error', message: msg })
        if (PERMISSION_RE.test(msg)) {
          setWriteDenied(`write rejected: ${msg}`)
        }
      }
    }
    await attempt()
    return rowStates().get(id)?.kind === 'approved'
  }

  /**
   * Approve `id` (if pending) plus all its pending descendants. Updates run
   * in small batches of 4 so 20+ flips neither hammer the backend nor
   * serialize into a long wait; progress and partial failures surface via
   * bulkProgress.
   */
  const approveSubtree = async (id: string): Promise<void> => {
    const targets = subtreeOf(id)
    if (targets.length === 0) return
    const progress: BulkProgress = {
      scopeId: id,
      done: 0,
      total: targets.length,
      failures: [],
    }
    setBulkProgress({ ...progress })
    const BATCH = 4
    for (let i = 0; i < targets.length; i += BATCH) {
      const batch = targets.slice(i, i + BATCH)
      const results = await Promise.all(batch.map((t) => approve(t.id)))
      progress.done += batch.length
      results.forEach((ok, j) => {
        if (!ok) progress.failures.push(batch[j]!.id)
      })
      setBulkProgress({ ...progress })
      // Permission failure or expired session: stop hammering. Parked
      // gestures replay individually after re-login.
      if (writeDenied() || session.expired()) break
    }
    // Leave the final progress (with any failures) visible; clear it only
    // when the run was fully clean so errors don't vanish under the user.
    if (progress.failures.length === 0) setBulkProgress(null)
  }

  // ── Urgent promotion (TE-5) ───────────────────────────────────────────────
  const [urgentStates, setUrgentStates] = createSignal<Map<string, UrgentState>>(new Map())

  const urgentState = (id: string): UrgentState => urgentStates().get(id) ?? { kind: 'idle' }

  const setUrgentState = (id: string, st: UrgentState): void => {
    setUrgentStates((prev) => {
      const next = new Map(prev)
      if (st.kind === 'idle') next.delete(id)
      else next.set(id, st)
      return next
    })
  }

  /** Patch one loaded item's priority in place (optimistic moves between the
   *  pinned URGENT section and its group happen reactively off this). */
  const patchPriority = (id: string, priority: string | null): void => {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, priority } : it)))
  }

  /**
   * Flip urgent on/off via `facet.update {id, priority}` — "urgent" promotes,
   * "" clears (verified live: `null` is treated as not-provided). Optimistic:
   * the row jumps to / leaves the pinned section immediately. Failures fan
   * out exactly like approve: auth-required parks on the session queue,
   * permission sets writeDenied, anything else is a per-row error + revert.
   * The facet may live outside the pending set (DAG-panel toggles on
   * non-pending facets) — the RPC still runs; the item patch is a no-op.
   */
  const setUrgent = async (id: string, urgent: boolean): Promise<boolean> => {
    const prev = items().find((it) => it.id === id)?.priority ?? null
    setUrgentState(id, { kind: 'saving' })
    patchPriority(id, urgent ? 'urgent' : null) // optimistic
    let ok = false
    const attempt = async (): Promise<void> => {
      try {
        // The typed facet client doesn't surface `priority` — use the raw
        // RPC layer (Layer 1), same as the machine-request toggle.
        const stream = conn.rpc.call('facet.update', {
          id,
          priority: urgent ? 'urgent' : '',
        })
        for await (const ev of extractData<TrakEvent>(stream)) {
          if (ev.type === 'facet_updated') {
            opts.onFacetUpdated?.(ev.facet)
            patchPriority(id, ev.facet.meta?.priority || null) // "" reads as cleared
          }
          if (ev.type === 'error') throw errorFromTrakEvent(ev)
        }
        ok = true
        setUrgentState(id, { kind: 'idle' })
      } catch (err) {
        if (session.intercept(err, attempt)) return // parked; replays after re-login
        patchPriority(id, prev) // revert the optimistic move
        const msg = err instanceof Error ? err.message : String(err)
        setUrgentState(id, { kind: 'error', message: msg })
        if (PERMISSION_RE.test(msg)) {
          setWriteDenied(`write rejected: ${msg}`)
        }
      }
    }
    await attempt()
    return ok
  }

  // Kick off the initial load immediately so the nav badge has a number
  // shortly after login, before the inbox destination is ever opened.
  void refresh()

  return {
    loading,
    loadError,
    loadStats,
    items,
    pendingCount,
    urgentCount,
    urgentItems,
    groups,
    tags,
    textFilter,
    setTextFilter,
    tagFilter,
    setTagFilter,
    sort,
    setSort,
    rowState,
    writeDenied,
    bulkProgress,
    subtreeOf,
    approve,
    approveSubtree,
    setUrgent,
    urgentState,
    refresh,
  }
}
