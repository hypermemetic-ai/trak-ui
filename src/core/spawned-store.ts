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
import type { Facet, TrakEvent } from '../lib/trak/refs/types'
import { spawnedBy, groupByHome, type SpawnedItem, type SpawnedGroup } from './spawned'

export interface SpawnedStore {
  loading: Accessor<boolean>
  loadError: Accessor<string | null>
  /** The flat spawned set for the loaded conversation. */
  items: Accessor<SpawnedItem[]>
  /** The spawned set grouped by home (titles resolved via `titleOf`). */
  groups: Accessor<SpawnedGroup[]>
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
}

export function createSpawnedStore(
  conn: TrakConnection,
  session: SessionStore,
  opts: SpawnedStoreOptions = {},
): SpawnedStore {
  const [loading, setLoading] = createSignal(false)
  const [loadError, setLoadError] = createSignal<string | null>(null)
  const [items, setItems] = createSignal<SpawnedItem[]>([])
  const [conversationId, setConversationId] = createSignal<string | null>(null)

  const groups = (): SpawnedGroup[] => groupByHome(items(), opts.titleOf)

  const load = async (convId: string): Promise<void> => {
    setConversationId(convId)
    setLoading(true)
    setLoadError(null)
    try {
      // One tenant-wide grep across ALL statuses (status null) — same shape as
      // the inbox load, but unfiltered by status so closed/done artifacts show.
      const facets: Facet[] = []
      for await (const ev of conn.facet.grep('.', null, null) as AsyncGenerator<TrakEvent>) {
        if (ev.type === 'search_result') facets.push(ev.facet)
      }
      // A newer load() may have superseded this one mid-stream — drop stale.
      if (conversationId() !== convId) return
      setItems(spawnedBy(facets, convId))
    } catch (err) {
      if (session.intercept(err)) return
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      if (conversationId() === convId) setLoading(false)
    }
  }

  return { loading, loadError, items, groups, conversationId, load }
}
