// Global search palette (TE-14) — Cmd/Ctrl-K command palette over EVERYTHING.
//
// Two tiers, one list:
//   * instant client-side fuzzy over every LOADED facet (the union map) plus
//     the root summaries (titles known before their trees load);
//   * debounced server-side reach over everything else via facet.grep
//     (facet.search's FTS index is corrupted — never used), streamed in
//     under the instant results with a shimmer while in flight.
//
// Enter / click opens the facet's dossier — the TE-11 ensureDossierContext
// machinery lazy-loads its containing root, so a hit in a never-expanded
// root lands on a full dossier. Empty query shows recently visited facets
// (localStorage; recorded by App on every dossier visit).

import { createSignal, createEffect, createMemo, For, Show, onCleanup, onMount } from 'solid-js'
import type { WorkloadStore } from '@core/workload-store'
import type { TrakConnection } from '@core/connection'
import {
  searchLoaded,
  mergeServerResults,
  grepPattern,
  pushRecent,
  type SearchEntry,
  type RankedResult,
  type RecentEntry,
} from '@core/search'
import { statusHex, codeOf, shortId } from '@core/dossier'
import type { TrakEvent } from '../lib/trak/refs/types'

const LOADED_LIMIT = 10
const MERGED_LIMIT = 20
const SERVER_DEBOUNCE_MS = 200
/** Drain the grep stream up to this many hits — ranking needs the full hit
 *  set (a broad word like "flow" greps 400+ bodies; the title-ranked top 20
 *  is what renders). Hits flush into the list incrementally as they stream. */
const SERVER_COLLECT_MAX = 2000
/** Flush partial server hits into the visible list every N results. */
const SERVER_FLUSH_EVERY = 25

// ─── Recents (localStorage) ─────────────────────────────────────────────────

const RECENTS_KEY = 'trak-search-recents'

function loadRecents(): RecentEntry[] {
  try {
    const raw = window.localStorage.getItem(RECENTS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (r): r is RecentEntry =>
        typeof r === 'object' && r !== null && typeof (r as RecentEntry).id === 'string',
    )
  } catch {
    return []
  }
}

/** Record a dossier visit (App calls this on every doc change). */
export function recordRecentVisit(id: string, title: string): void {
  try {
    window.localStorage.setItem(
      RECENTS_KEY,
      JSON.stringify(pushRecent(loadRecents(), { id, title })),
    )
  } catch {
    // Storage unavailable (private mode etc.) — recents just stay empty.
  }
}

// ─── Remote breadcrumb resolution ───────────────────────────────────────────

interface Crumb {
  rootTitle: string | null
  parentTitle: string | null
}

export function SearchPalette(props: {
  store: WorkloadStore
  conn: TrakConnection
  onClose: () => void
}) {
  let inputEl: HTMLInputElement | undefined
  const [query, setQuery] = createSignal('')
  const [cursor, setCursor] = createSignal(0)
  const [serverHits, setServerHits] = createSignal<SearchEntry[]>([])
  const [serverLoading, setServerLoading] = createSignal(false)
  // parentId per remote hit (grep returns full facets) seeds the crumb walk.
  const remoteParents = new Map<string, string | null>()

  onMount(() => inputEl?.focus())

  // ── Tier 1: the loaded corpus (union map + root summaries) ───────────────
  const loadedEntries = createMemo<SearchEntry[]>(() => {
    const out: SearchEntry[] = []
    const seen = new Set<string>()
    const idx = props.store.index()
    if (idx) {
      for (const n of idx.byId.values()) {
        out.push({ id: n.id, title: n.title, status: n.status })
        seen.add(n.id)
      }
    }
    // Unloaded roots are still findable — facet.list gave us their titles.
    for (const r of props.store.roots()) {
      if (!seen.has(r.id)) out.push({ id: r.id, title: r.title, status: r.status })
    }
    return out
  })

  const loadedResults = createMemo<RankedResult[]>(() =>
    searchLoaded(loadedEntries(), query(), LOADED_LIMIT),
  )

  // ── Tier 2: server reach via facet.grep (debounced, generation-guarded) ──
  let generation = 0
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  createEffect(() => {
    const q = query().trim()
    const gen = ++generation
    clearTimeout(debounceTimer)
    if (!q) {
      setServerHits([])
      setServerLoading(false)
      return
    }
    setServerLoading(true)
    debounceTimer = setTimeout(() => {
      void (async () => {
        const hits: SearchEntry[] = []
        try {
          for await (const ev of props.conn.facet.grep(
            grepPattern(q),
            null,
            null,
          ) as AsyncGenerator<TrakEvent>) {
            if (gen !== generation) return // a newer query took over
            if (ev.type === 'search_result') {
              const f = ev.facet
              hits.push({ id: f.id, title: f.title, status: f.status })
              remoteParents.set(f.id, f.parentId ?? null)
              // Stream results in: flush the partial set periodically so the
              // list fills while the grep is still draining.
              if (hits.length % SERVER_FLUSH_EVERY === 0) setServerHits([...hits])
              if (hits.length >= SERVER_COLLECT_MAX) break
            }
          }
        } catch {
          // Server reach failing leaves the loaded tier standing.
        }
        if (gen !== generation) return
        setServerHits(hits)
        setServerLoading(false)
      })()
    }, SERVER_DEBOUNCE_MS)
  })
  onCleanup(() => clearTimeout(debounceTimer))

  const results = createMemo<RankedResult[]>(() =>
    mergeServerResults(loadedResults(), serverHits(), query(), MERGED_LIMIT),
  )

  // ── Recents (empty-query view) ────────────────────────────────────────────
  const recents = loadRecents()
  const showingRecents = (): boolean => query().trim().length === 0

  /** The navigable rows: results, or recents when the query is empty. */
  const rows = createMemo<{ id: string; title: string; status: string | null; remote: boolean }[]>(
    () => {
      if (!showingRecents()) {
        return results().map((r) => ({
          id: r.id,
          title: r.title,
          status: r.status,
          remote: r.remote,
        }))
      }
      return recents.map((r) => {
        const live = props.store.node(r.id)
        return {
          id: r.id,
          title: live?.title ?? r.title ?? shortId(r.id),
          status: live?.status ?? null,
          remote: false,
        }
      })
    },
  )

  // Reset the cursor only when the visible row ID LIST actually changes —
  // background recomputes (edges landing re-derive the union index) keep the
  // same ids and must not yank the cursor out from under arrow-key travel.
  let lastRowKey = ''
  createEffect(() => {
    const key = rows()
      .map((r) => r.id)
      .join('|')
    if (key !== lastRowKey) {
      lastRowKey = key
      setCursor(0)
    }
  })

  // ── Breadcrumbs: root name + parent for every row ─────────────────────────
  // Loaded facets resolve from the union index; remote hits walk parent ids
  // over RPC (cached across queries; only displayed rows resolve).
  const [crumbCache, setCrumbCache] = createSignal<Map<string, Crumb>>(new Map())
  const crumbsInFlight = new Set<string>()

  const rootNameOf = (rootId: string | null): string | null => {
    if (!rootId) return null
    const summary = props.store.roots().find((r) => r.id === rootId)
    return summary?.title ?? props.store.node(rootId)?.title ?? null
  }

  const localCrumb = (id: string): Crumb | null => {
    const n = props.store.node(id)
    if (!n) return null
    const rootId = props.store.rootOf(id)
    const parent = n.parentId ? props.store.node(n.parentId) : null
    return {
      rootTitle: rootNameOf(rootId),
      parentTitle: parent && parent.id !== rootId ? parent.title : null,
    }
  }

  /** id → {title, parentId}, RPC results cached across queries. */
  const nodeCache = new Map<string, { title: string; parentId: string | null }>()

  const lookupNode = async (
    id: string,
  ): Promise<{ title: string; parentId: string | null } | null> => {
    const cached = nodeCache.get(id)
    if (cached) return cached
    const local = props.store.node(id)
    if (local) return { title: local.title, parentId: local.parentId }
    const summary = props.store.roots().find((r) => r.id === id)
    if (summary) return { title: summary.title, parentId: null }
    for await (const ev of props.conn.facet.get(id) as AsyncGenerator<TrakEvent>) {
      if (ev.type === 'facet_detail') {
        const entry = { title: ev.facet.title, parentId: ev.facet.parentId ?? null }
        nodeCache.set(id, entry)
        return entry
      }
      if (ev.type === 'error') return null
    }
    return null
  }

  const resolveRemoteCrumb = async (id: string): Promise<void> => {
    if (crumbsInFlight.has(id)) return
    crumbsInFlight.add(id)
    try {
      let parentTitle: string | null = null
      let rootTitle: string | null = null
      let cur = remoteParents.get(id) ?? null
      for (let hop = 0; cur && hop < 16; hop++) {
        const n = await lookupNode(cur)
        if (!n) break
        // The immediate parent only reads as a crumb when it isn't the root.
        if (hop === 0 && n.parentId) parentTitle = n.title
        if (!n.parentId) {
          rootTitle = n.title
          break
        }
        cur = n.parentId
      }
      setCrumbCache((prev) => new Map(prev).set(id, { rootTitle, parentTitle }))
    } finally {
      crumbsInFlight.delete(id)
    }
  }

  // Resolve crumbs for displayed remote rows.
  createEffect(() => {
    for (const r of results()) {
      if (!r.remote) continue
      if (props.store.node(r.id)) continue
      if (!crumbCache().has(r.id)) void resolveRemoteCrumb(r.id)
    }
  })

  const crumbOf = (id: string): Crumb => {
    return localCrumb(id) ?? crumbCache().get(id) ?? { rootTitle: null, parentTitle: null }
  }

  // ── Choose / navigate ─────────────────────────────────────────────────────
  const choose = (id: string, title: string): void => {
    recordRecentVisit(id, title)
    props.onClose()
    // The dossier view's TE-11 machinery lazy-loads the containing root.
    props.store.openDossier(id)
  }

  const onKeyDown = (e: KeyboardEvent): void => {
    const n = rows().length
    if (e.key === 'Escape') {
      e.preventDefault()
      props.onClose()
    } else if (e.key === 'ArrowDown' && n > 0) {
      e.preventDefault()
      setCursor((c) => (c + 1) % n)
    } else if (e.key === 'ArrowUp' && n > 0) {
      e.preventDefault()
      setCursor((c) => (c - 1 + n) % n)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const row = rows()[cursor()]
      if (row) choose(row.id, row.title)
    }
  }

  return (
    <div class="search-overlay" onClick={() => props.onClose()}>
      <div
        class="search-palette"
        role="dialog"
        aria-label="global search"
        onClick={(e) => e.stopPropagation()}
      >
        <div class="search-input-row">
          <span class="search-icon">⌕</span>
          <input
            ref={inputEl}
            class="search-input"
            type="text"
            placeholder="search every facet — title or id…"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={onKeyDown}
          />
          <kbd class="search-kbd">esc</kbd>
        </div>
        <div class="search-results" role="listbox">
          <Show when={showingRecents()}>
            <Show
              when={rows().length > 0}
              fallback={<div class="search-empty">type to search across every root</div>}
            >
              <div class="search-section-label">recently visited</div>
            </Show>
          </Show>
          <For each={rows()}>
            {(r, i) => (
              <button
                type="button"
                class={`search-row ${i() === cursor() ? 'active' : ''}`}
                data-result-id={r.id}
                role="option"
                aria-selected={i() === cursor()}
                onMouseEnter={() => setCursor(i())}
                onClick={() => choose(r.id, r.title)}
              >
                <span
                  class="dossier-dot"
                  style={{ background: r.status ? statusHex(r.status) : '#3a4154' }}
                  title={r.status ?? ''}
                />
                <span class="search-row-title">{r.title}</span>
                <span class="search-row-crumb">
                  <Show when={crumbOf(r.id).parentTitle}>
                    <span class="search-row-parent">
                      {codeOf(crumbOf(r.id).parentTitle!)}
                    </span>
                  </Show>
                  <Show when={crumbOf(r.id).rootTitle}>
                    <span class="search-row-root">{codeOf(crumbOf(r.id).rootTitle!)}</span>
                  </Show>
                </span>
              </button>
            )}
          </For>
          <Show when={!showingRecents() && serverLoading()}>
            <div class="search-shimmer-row" aria-hidden="true">
              <span class="search-shimmer" />
            </div>
            <div class="search-shimmer-row" aria-hidden="true">
              <span class="search-shimmer" style={{ width: '55%' }} />
            </div>
          </Show>
          <Show
            when={!showingRecents() && !serverLoading() && rows().length === 0}
          >
            <div class="search-empty">no facets match “{query().trim()}”</div>
          </Show>
        </div>
        <div class="search-footer">
          <span>↑↓ navigate</span>
          <span>↵ open dossier</span>
          <span class="search-footer-reach">
            {serverLoading() ? 'searching every root…' : 'searches all roots'}
          </span>
        </div>
      </div>
    </div>
  )
}
