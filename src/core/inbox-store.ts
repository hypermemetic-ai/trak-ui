// Reactive wrapper around the pure inbox logic (core/inbox.ts).
//
// Owns: the pending set, ancestry resolution, filter/sort state, per-row
// approve state (optimistic), bulk-approve progress, and the write-permission
// hint. Created once per connection by ScopeView so the nav badge knows the
// queue size without the inbox view being open.

import { createSignal, createMemo, type Accessor } from 'solid-js'
import type { TrakConnection } from './connection'
import type { Facet, TrakEvent } from '../lib/trak/refs/types'
import {
  resolveAncestry,
  buildItems,
  sortItems,
  filterItems,
  groupItems,
  pendingSubtreeOf,
  collectTags,
  type AncestryNode,
  type PendingItem,
  type InboxGroup,
  type SortOrder,
} from './inbox'

/** Per-row approval lifecycle. */
export type RowState =
  | { kind: 'idle' }
  | { kind: 'approving' }
  | { kind: 'approved' }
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

export interface InboxStore {
  loading: Accessor<boolean>
  loadError: Accessor<string | null>
  loadStats: Accessor<LoadStats | null>

  /** All loaded items (including ones approved this session). */
  items: Accessor<PendingItem[]>
  /** Count of still-pending items — drives the nav badge. */
  pendingCount: Accessor<number>
  /** Filtered + sorted + grouped view of the still-pending items. */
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
   *  approve buttons disable with this hint instead of silently failing. */
  writeDenied: Accessor<string | null>
  bulkProgress: Accessor<BulkProgress | null>

  /** Pending facets an approve-subtree on `id` would flip (for confirms). */
  subtreeOf: (id: string) => PendingItem[]

  approve: (id: string) => Promise<boolean>
  approveSubtree: (id: string) => Promise<void>
  refresh: () => Promise<void>
}

const PERMISSION_RE = /forbidden|unauthoriz|permission|denied|not allowed|requires .*role/i

export function createInboxStore(conn: TrakConnection): InboxStore {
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
  const tags = createMemo(() => collectTags(items()))

  const groups = createMemo<InboxGroup[]>(() => {
    // Filter on the FULL item list (approved rows stay visible, struck
    // through, until the next refresh) but order/group by the live sort.
    const visible = filterItems(items(), textFilter(), tagFilter())
    return groupItems(sortItems(visible, sort()))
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
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  /**
   * Flip one facet pending → ready. Optimistic: the row shows "ready"
   * immediately; on failure it reverts to an error state (and trips the
   * writeDenied hint when the failure is permission-shaped).
   */
  const approve = async (id: string): Promise<boolean> => {
    if (rowState(id).kind === 'approved') return true
    setRowState(id, { kind: 'approved' }) // optimistic
    try {
      for await (const ev of conn.facet.update(id, null, 'ready', null) as AsyncGenerator<TrakEvent>) {
        if (ev.type === 'error') throw new Error(ev.message)
      }
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setRowState(id, { kind: 'error', message: msg })
      if (PERMISSION_RE.test(msg)) {
        setWriteDenied(`write rejected: ${msg}`)
      }
      return false
    }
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
      if (writeDenied()) break // permission failure: stop hammering
    }
    // Leave the final progress (with any failures) visible; clear it only
    // when the run was fully clean so errors don't vanish under the user.
    if (progress.failures.length === 0) setBulkProgress(null)
  }

  // Kick off the initial load immediately so the nav badge has a number
  // shortly after login, before the inbox view is ever opened.
  void refresh()

  return {
    loading,
    loadError,
    loadStats,
    items,
    pendingCount,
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
    refresh,
  }
}
