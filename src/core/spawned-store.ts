// Reactive wrapper around the pure conversation-gather logic (core/spawned.ts).
//
// Owns a per-conversation gather: it runs the SAME tenant-wide grep the Inbox
// calls (`conn.facet.grep('.', null, <status>)`) but across ALL statuses
// (status arg null), then filters client-side to facets whose
// `meta.conversation == <this facet id>` and groups them by home. The grep
// result carries `meta`, so no backend change is needed (CONV-GATHER ships now;
// Build A — backend query-by-meta — later swaps only the data source).
//
// Lazy: the store does nothing until `load(conversationId)` is called (the
// dossier triggers it for the open facet). Reads are anonymous-tolerant on
// trak; auth-required failures route through the shared SessionStore exactly
// like every other read, so a parked gather replays after re-login.

import { createSignal, type Accessor } from 'solid-js'
import type { TrakConnection } from './connection'
import type { SessionStore } from './session'
import type { Edge, Facet, TrakEvent } from '../lib/trak/refs/types'
import type { DagEdge, DagNode } from './dag'
import {
  spawnedBy,
  groupByHome,
  groupSpawned,
  spawnedTags,
  toDagNodes,
  interEdges,
  visibleSpawned,
  type SpawnedItem,
  type SpawnedGroup,
  type AxisGroup,
  type GroupAxis,
} from './spawned'

/** Bounded-concurrency map over a work list (mirrors the WorkloadStore's
 *  links-fetch pool — keeps the inter-edge gather from flooding the stream). */
async function pool<T>(
  items: readonly T[],
  size: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!
      await run(item)
    }
  })
  await Promise.all(workers)
}

export interface SpawnedStore {
  loading: Accessor<boolean>
  loadError: Accessor<string | null>
  /** The flat spawned set for the loaded conversation. */
  items: Accessor<SpawnedItem[]>
  /** The spawned set grouped by home (titles resolved via `titleOf`). */
  groups: Accessor<SpawnedGroup[]>
  /** TE-25: the spawned set grouped along `axis` into uniform labeled buckets
   *  (project=tags / milestone=parent scope / concept=chosen tag). Empty for
   *  the `dependency` axis (that lens is the DAG). `concept` selects the
   *  partition keyword for the concept axis. Home titles resolve via `titleOf`. */
  axisGroups: (axis: GroupAxis, concept?: string) => AxisGroup[]
  /** Distinct tags across the spawned set — the concept-axis candidates. */
  tags: Accessor<string[]>
  /** The gathered facets as flat DagNodes — the node-set the SPAWNED DAG
   *  lays out. These back the renderer directly so spawned facets render
   *  even when absent from the WorkloadStore's loaded subtree. */
  nodes: Accessor<DagNode[]>
  /** The INTER-edges of the gathered set: links whose BOTH endpoints are in
   *  the set (the cross-home wiring). Empty until the per-node links fetch
   *  lands; the DAG re-lays-out reactively when it does. */
  edges: Accessor<DagEdge[]>
  /** A links() fetch for the inter-edge gather is in flight. */
  edgesLoading: Accessor<boolean>
  /** The conversation id the current data is for (null before first load). */
  conversationId: Accessor<string | null>
  /** Gather everything provenance-tagged to `conversationId`. Re-running with
   *  the same id refreshes; a new id replaces. */
  load: (conversationId: string) => Promise<void>
}

export interface SpawnedStoreOptions {
  /** Resolve a home (parent) id to a display title — the WorkloadStore's
   *  node() when the home is loaded; absent homes render by short id. */
  titleOf?: (id: string) => string | undefined
  /** The global hide-archived toggle (WorkloadStore.showArchived). When false
   *  (default), archived facets are excluded from the spawned set so the panel
   *  honors the same toggle the trees/DAG do. Read reactively so flipping the
   *  toggle re-filters the list, the groups, and the DAG node-set live. */
  showArchived?: Accessor<boolean>
}

export function createSpawnedStore(
  conn: TrakConnection,
  session: SessionStore,
  opts: SpawnedStoreOptions = {},
): SpawnedStore {
  const [loading, setLoading] = createSignal(false)
  const [loadError, setLoadError] = createSignal<string | null>(null)
  // Raw gather (all statuses incl. archived) backs the edge fetch; the public
  // items()/nodes() apply the hide-archived filter on top.
  const [rawItems, setRawItems] = createSignal<SpawnedItem[]>([])
  const [rawNodes, setRawNodes] = createSignal<DagNode[]>([])
  const [edges, setEdges] = createSignal<DagEdge[]>([])
  const [edgesLoading, setEdgesLoading] = createSignal(false)
  const [conversationId, setConversationId] = createSignal<string | null>(null)

  const showArchived = opts.showArchived ?? ((): boolean => false)
  // Public, hide-archived-filtered views over the raw gather. The toggle flips
  // showArchived() and these re-derive reactively.
  const items = (): SpawnedItem[] => visibleSpawned(rawItems(), showArchived())
  const visibleNodeIds = (): Set<string> => new Set(items().map((it) => it.id))
  const nodes = (): DagNode[] => {
    const keep = visibleNodeIds()
    return rawNodes().filter((n) => keep.has(n.id))
  }

  const groups = (): SpawnedGroup[] => groupByHome(items(), opts.titleOf)
  const axisGroups = (axis: GroupAxis, concept?: string): AxisGroup[] =>
    groupSpawned(axis, items(), { titleOf: opts.titleOf, concept })
  const tags = (): string[] => spawnedTags(items())

  // Gather the inter-edges of the spawned set: fetch each gathered facet's
  // outgoing links, keep only edges whose BOTH endpoints are in the set. The
  // cross-home edges (a build's depends_on into a sibling spike, a spike's
  // supports back to the scope) are the whole point — they make the provenance
  // set a DAG. Runs after the node-set lands; the layout re-runs reactively.
  const gatherEdges = async (convId: string, set: ReadonlySet<string>): Promise<void> => {
    if (set.size === 0) {
      if (conversationId() === convId) setEdges([])
      return
    }
    setEdgesLoading(true)
    try {
      const found: DagEdge[] = []
      await pool([...set], 8, async (id) => {
        try {
          for await (const ev of conn.facet.links(id, 'outgoing', null) as AsyncGenerator<TrakEvent>) {
            if (ev.type === 'link_detail' || ev.type === 'link_created') {
              const e = ev.edge as Edge
              found.push({ fromId: e.fromId, toId: e.toId, kind: e.kind })
            }
          }
        } catch {
          // Per-facet links() failure is non-fatal — the rest still wire up.
        }
      })
      // A newer load() may have superseded this gather — drop stale results.
      if (conversationId() !== convId) return
      setEdges(interEdges(found, set))
    } finally {
      if (conversationId() === convId) setEdgesLoading(false)
    }
  }

  const load = async (convId: string): Promise<void> => {
    setConversationId(convId)
    setLoading(true)
    setLoadError(null)
    setEdges([])
    try {
      // One tenant-wide grep across ALL statuses (status null) — same shape as
      // the inbox load, but unfiltered by status so closed/done artifacts show.
      const facets: Facet[] = []
      for await (const ev of conn.facet.grep('.', null, null) as AsyncGenerator<TrakEvent>) {
        if (ev.type === 'search_result') facets.push(ev.facet)
      }
      // A newer load() may have superseded this one mid-stream — drop stale.
      if (conversationId() !== convId) return
      const spawnedFacets = facets.filter(
        (f) => f.id !== convId && spawnedBy([f], convId).length > 0,
      )
      setRawItems(spawnedBy(facets, convId))
      setRawNodes(toDagNodes(spawnedFacets))
      // Fan the inter-edge gather out in the background — the list/DAG paints
      // immediately; edges fade in as the per-node links() calls return.
      void gatherEdges(convId, new Set(spawnedFacets.map((f) => f.id)))
    } catch (err) {
      if (session.intercept(err)) return
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      if (conversationId() === convId) setLoading(false)
    }
  }

  return {
    loading,
    loadError,
    items,
    groups,
    axisGroups,
    tags,
    nodes,
    edges,
    edgesLoading,
    conversationId,
    load,
  }
}
