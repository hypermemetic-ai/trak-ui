// TE-26: reactive wrapper around the pure relationships logic
// (core/relationships.ts). Owns a per-facet edge gather: ONE
// `facet.links(id, 'both')` call returns every edge on the open facet — all
// kinds, both directions — which the pure `relGroups` buckets for the panel.
//
// Title resolution: the other endpoint's title comes from the WorkloadStore
// first (already-loaded nodes cost nothing); endpoints outside the loaded
// subtree are resolved with a BOUNDED, deduped `facet.get` fan-out so a richly
// connected facet doesn't flood the stream.
//
// Lazy: nothing runs until `load(id)`. Reads are anonymous-tolerant on trak;
// auth-required failures route through the shared SessionStore (parked + replay
// after re-login) exactly like every other store.

import { createSignal, type Accessor } from 'solid-js'
import type { TrakConnection } from './connection'
import type { SessionStore } from './session'
import type { Edge, TrakEvent } from '../lib/trak/refs/types'
import type { DagEdge } from './dag'
import { relGroups, type RelGroup } from './relationships'

/** Bounded-concurrency map over a work list (mirrors the WorkloadStore /
 *  SpawnedStore links-fetch pool — keeps the title fan-out from flooding). */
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

export interface RelationshipsStore {
  loading: Accessor<boolean>
  loadError: Accessor<string | null>
  /** The open facet's edges grouped by kind/direction (empty until load). */
  groups: Accessor<RelGroup[]>
  /** The facet id the current data is for (null before first load). */
  facetId: Accessor<string | null>
  /** Resolve an endpoint id to a display title — store node first, then a
   *  lazily-fetched title for endpoints outside the loaded subtree (undefined
   *  until the bounded get() lands). */
  titleOf: (id: string) => string | undefined
  /** Load every edge on `facet`. Re-running with the same id refreshes; a new
   *  id replaces. */
  load: (id: string) => Promise<void>
}

export interface RelationshipsStoreOptions {
  /** Resolve an endpoint id to a title already loaded in the WorkloadStore —
   *  checked before any RPC. Absent endpoints fall through to facet.get. */
  storeTitleOf?: (id: string) => string | undefined
}

export function createRelationshipsStore(
  conn: TrakConnection,
  session: SessionStore,
  opts: RelationshipsStoreOptions = {},
): RelationshipsStore {
  const [loading, setLoading] = createSignal(false)
  const [loadError, setLoadError] = createSignal<string | null>(null)
  const [groups, setGroups] = createSignal<RelGroup[]>([])
  const [facetId, setFacetId] = createSignal<string | null>(null)
  // Endpoint titles fetched for ids outside the loaded subtree.
  const [extraTitles, setExtraTitles] = createSignal<Map<string, string>>(new Map())

  const titleOf = (id: string): string | undefined =>
    opts.storeTitleOf?.(id) ?? extraTitles().get(id)

  /** facet.get → title (null when unreadable/missing). */
  const fetchTitle = async (id: string): Promise<string | null> => {
    for await (const ev of conn.facet.get(id) as AsyncGenerator<TrakEvent>) {
      if (ev.type === 'facet_detail') return ev.facet.title
      if (ev.type === 'error') return null
    }
    return null
  }

  /** Resolve titles for endpoints the store doesn't know, bounded + deduped. */
  const resolveTitles = async (id: string, ids: readonly string[]): Promise<void> => {
    const want = [...new Set(ids)].filter(
      (other) => opts.storeTitleOf?.(other) === undefined && !extraTitles().has(other),
    )
    if (want.length === 0) return
    const found = new Map<string, string>()
    await pool(want, 8, async (other) => {
      try {
        const title = await fetchTitle(other)
        if (title !== null) found.set(other, title)
      } catch {
        // A single unreadable endpoint is non-fatal — its row renders by id.
      }
    })
    // A newer load() may have superseded this resolve — drop stale results.
    if (facetId() !== id || found.size === 0) return
    setExtraTitles((prev) => {
      const next = new Map(prev)
      for (const [k, v] of found) next.set(k, v)
      return next
    })
  }

  const load = async (id: string): Promise<void> => {
    setFacetId(id)
    setLoading(true)
    setLoadError(null)
    setGroups([])
    setExtraTitles(new Map())
    try {
      const edges: DagEdge[] = []
      for await (const ev of conn.facet.links(id, 'both', null) as AsyncGenerator<TrakEvent>) {
        if (ev.type === 'link_detail' || ev.type === 'link_created') {
          const e = ev.edge as Edge
          edges.push({ fromId: e.fromId, toId: e.toId, kind: e.kind })
        }
      }
      // A newer load() may have superseded this one mid-stream — drop stale.
      if (facetId() !== id) return
      const gs = relGroups(id, edges)
      setGroups(gs)
      // Fan the title resolution out in the background — rows paint by id
      // immediately and the titles fade in as the bounded get()s return.
      const others = gs.flatMap((g) => [...g.out, ...g.in].map((r) => r.otherId))
      void resolveTitles(id, others)
    } catch (err) {
      if (session.intercept(err)) return
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      if (facetId() === id) setLoading(false)
    }
  }

  return { loading, loadError, groups, facetId, titleOf, load }
}
