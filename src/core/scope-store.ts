// Reactive navigation + scope state shared by the whole app.
//
// Owns: the destination (inbox / browse), the Browse scope (a facet id whose
// ancestry produces the breadcrumb), the loaded graph for the current scope,
// the search query, the active lens, the selected facet (detail panel), and
// the graph layout choice. All views subscribe to the same signals so lens
// switching is instantaneous — no reload, no flicker.
//
// URL sync: on construction, the store hydrates from window.location
// (pathname + search) and then subscribes its own changes back to the
// History API. A suppress flag guards against the popstate -> store ->
// pushState feedback loop. The store also exposes hydrateFromLocation(...)
// so popstate handling doesn't re-implement the parse path.
//
// Breadcrumbs: scope frames are computed from the ROUTE FACET'S ANCESTRY
// (one cached resolveChain walk), not from accumulated drill history. A
// deep link to /b/<uuid> gets the same crumb as ten drills would have.

import {
  createSignal,
  createMemo,
  createEffect,
  batch,
  untrack,
  type Accessor,
} from 'solid-js'
import { loadGraph, loadFullSubtree, mergeGraph, type GraphData } from './graph'
import type { TrakConnection } from './connection'
import type { TrakEvent } from '../lib/trak/refs/types'
import type { LayoutKind } from './layouts'
import { resolveChain, type AncestryNode } from './ancestry'
import {
  parseLocation,
  serializeState,
  classifyTransition,
  defaultUrlState,
  type UrlState,
  type Dest,
  type LensKind,
  type DetailTab,
} from './url-state'

export type { Dest, LensKind, DetailTab } from './url-state'

export interface ScopeFrame {
  rootId: string | null // null = workspace root (all root facets + their children)
  title: string
}

export interface ScopeStore {
  /** Active destination: 'inbox' (default landing) or 'browse'. */
  dest: Accessor<Dest>
  /** Breadcrumb frames: workspace + the route facet's ancestry, root first. */
  scope: Accessor<ScopeFrame[]>
  current: Accessor<ScopeFrame>
  graph: Accessor<GraphData | null>
  loading: Accessor<boolean>
  loadError: Accessor<string | null>
  query: Accessor<string>
  /** Active Browse lens (outline / graph / board / map). */
  lens: Accessor<LensKind>
  /** Selected facet id — drives the detail panel; URL-synced as ?sel=. */
  selected: Accessor<string | null>
  /** Active detail-panel tab — sticky across selection changes and panel
   *  close/reopen within a session; URL-synced as ?tab= (replace). */
  detailTab: Accessor<DetailTab>
  /** Active graph-lens layout algorithm (URL-synced). */
  layout: Accessor<LayoutKind>
  /** Full-subtree graph used exclusively by the map lens. Null until the
   *  lens is selected (we don't pay the load cost up front). */
  treemapGraph: Accessor<GraphData | null>
  treemapLoading: Accessor<boolean>

  setQuery: (q: string) => void
  setLens: (l: LensKind) => void
  setSelected: (id: string | null) => void
  setDetailTab: (t: DetailTab) => void
  setLayout: (l: LayoutKind) => void

  /** Navigate to the inbox destination (push). Clears selection. */
  goInbox: () => void
  /** Navigate to Browse, optionally re-scoping and selecting (push). */
  goBrowse: (facetId?: string | null, sel?: string | null) => void
  /** Drill into a facet: re-scope Browse to it (push). */
  drill: (rootId: string, title: string) => void
  /** Jump to a breadcrumb frame by index (push when it changes scope). */
  navigateTo: (idx: number) => void
  /** Lazy-load children of a facet into the current graph (no scope change). */
  expandFacet: (id: string) => Promise<void>
  /** Cached parent-chain walk (root-first, includes the facet itself).
   *  Shared by the breadcrumb, the detail panel's ancestry crumb, and
   *  "open in Browse" links. */
  resolveChain: (id: string) => Promise<AncestryNode[]>
  /** Re-hydrate all URL-tracked signals from a location WITHOUT triggering
   *  a history write. Called on popstate. */
  hydrateFromLocation: (pathname: string, search: string) => void
}

export function createScopeStore(conn: TrakConnection): ScopeStore {
  // ── Boot: parse URL once, before signals subscribe to themselves ────────
  const initial: UrlState =
    typeof window !== 'undefined'
      ? parseLocation(window.location.pathname, window.location.search)
      : defaultUrlState()

  const [dest, setDest] = createSignal<Dest>(initial.dest)
  const [routeFacet, setRouteFacet] = createSignal<string | null>(initial.facetId)
  const [scope, setScope] = createSignal<ScopeFrame[]>(
    initial.facetId
      ? [
          { rootId: null, title: 'workspace' },
          { rootId: initial.facetId, title: initial.facetId },
        ]
      : [{ rootId: null, title: 'workspace' }],
  )
  const [graph, setGraph] = createSignal<GraphData | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [loadError, setLoadError] = createSignal<string | null>(null)
  const [query, setQuery] = createSignal(initial.q)
  const [lens, setLens] = createSignal<LensKind>(initial.lens)
  const [selected, setSelected] = createSignal<string | null>(initial.sel)
  const [detailTab, setDetailTab] = createSignal<DetailTab>(initial.tab)
  const [layout, setLayout] = createSignal<LayoutKind>(initial.layout)
  const [treemapGraph, setTreemapGraph] = createSignal<GraphData | null>(null)
  const [treemapLoading, setTreemapLoading] = createSignal(false)

  const current = createMemo(() => {
    const s = scope()
    return s[s.length - 1]!
  })

  // ── Ancestry cache ───────────────────────────────────────────────────────
  // id -> AncestryNode, persists for the store's lifetime. Seeded by every
  // graph load (each node carries title + parentId) and by drill(), so crumb
  // building rarely needs an RPC at all.
  const ancestryCache = new Map<string, AncestryNode>()

  const fetchAncestryNode = async (id: string): Promise<AncestryNode | null> => {
    for await (const ev of conn.facet.get(id) as AsyncGenerator<TrakEvent>) {
      if (ev.type === 'facet_detail') {
        return { id: ev.facet.id, title: ev.facet.title, parentId: ev.facet.parentId }
      }
      if (ev.type === 'error') return null
    }
    return null
  }

  const chainOf = (id: string): Promise<AncestryNode[]> =>
    resolveChain(id, fetchAncestryNode, ancestryCache)

  // ── Breadcrumb frames from route-facet ancestry ─────────────────────────
  // When the Browse scope changes, resolve the route facet's parent chain
  // and rebuild the frames. Placeholder (raw id as title) renders until the
  // chain lands; cached chains resolve synchronously-fast.
  createEffect(() => {
    const id = routeFacet()
    if (id === null) {
      setScope([{ rootId: null, title: 'workspace' }])
      return
    }
    // Placeholder while resolving — keep a known title if we have one.
    const known = ancestryCache.get(id)
    setScope([
      { rootId: null, title: 'workspace' },
      { rootId: id, title: known?.title ?? id },
    ])
    void (async () => {
      const chain = await chainOf(id)
      // Guard against a stale resolution landing after another navigation.
      if (untrack(routeFacet) !== id) return
      if (chain.length === 0) return // unresolvable: keep the placeholder
      setScope([
        { rootId: null, title: 'workspace' },
        ...chain.map((n) => ({ rootId: n.id, title: n.title })),
      ])
    })()
  })

  // ── Graph loading ────────────────────────────────────────────────────────
  // Reload whenever the Browse scope changes. Lens switches do NOT reload —
  // they just toggle which component reads the signals. The graph is only
  // loaded for the browse destination (the inbox never reads it), but once
  // loaded it sticks across dest switches.
  let graphLoadedFor: string | null | undefined // undefined = never loaded
  createEffect(() => {
    if (dest() !== 'browse') return
    const rootId = routeFacet()
    if (graphLoadedFor !== undefined && graphLoadedFor === rootId) return
    graphLoadedFor = rootId
    setLoading(true)
    setLoadError(null)
    setGraph(null)
    void (async () => {
      try {
        // maxDepth: 0 → "constellation at the current scope" (~14–18 nodes).
        const g = await loadGraph(conn, {
          rootId: rootId ?? undefined,
          maxDepth: 0,
        })
        // Seed the ancestry cache with every loaded node — makes breadcrumb
        // and detail-crumb building free for anything visible on screen.
        for (const n of g.nodes) {
          ancestryCache.set(n.id, { id: n.id, title: n.title, parentId: n.parentId })
        }
        // eslint-disable-next-line no-console
        console.log('[trak] scope', rootId ?? 'workspace', '→', g.nodes.length, 'nodes,', g.edges.length, 'edges')
        if (untrack(routeFacet) === rootId) setGraph(g)
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoading(false)
      }
    })()
  })

  // Treemap loader: walks the full subtree under the current scope. Only runs
  // when the map lens is active so we don't pay the round-trip cost
  // (currently ~900 nodes / multi-second load) for users who never look at it.
  createEffect(() => {
    if (dest() !== 'browse' || lens() !== 'map') return
    const rootId = routeFacet()
    setTreemapLoading(true)
    setTreemapGraph(null)
    const t0 = performance.now()
    void (async () => {
      try {
        const g = await loadFullSubtree(conn, rootId)
        // eslint-disable-next-line no-console
        console.log(
          '[trak/treemap] scope',
          rootId ?? 'workspace',
          '→',
          g.nodes.length,
          'nodes loaded in',
          Math.round(performance.now() - t0),
          'ms',
        )
        setTreemapGraph(g)
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[trak/treemap] load failed', err)
      } finally {
        setTreemapLoading(false)
      }
    })()
  })

  // ── URL sync ─────────────────────────────────────────────────────────────
  const currentUrlState = (): UrlState => ({
    dest: dest(),
    facetId: routeFacet(),
    lens: lens(),
    sel: selected(),
    tab: detailTab(),
    q: query(),
    layout: layout(),
  })

  // Suppress flag: when true, the store -> URL effect does not write history.
  let suppressUrlWrite = false

  // Track the previous UrlState so classifyTransition can compare. Wrapped in
  // untrack so reading the signals here doesn't subscribe the outer owner.
  let lastUrlState: UrlState = untrack(() => currentUrlState())

  if (typeof window !== 'undefined') {
    // Canonicalize the boot URL ("/" -> "/inbox", legacy v1 queries -> v2).
    // replaceState — boot is not a navigation.
    const canonical = serializeState(lastUrlState)
    if (canonical !== window.location.pathname + window.location.search) {
      window.history.replaceState({}, '', canonical)
    }

    createEffect(() => {
      const next = currentUrlState()
      if (suppressUrlWrite) {
        lastUrlState = next
        return
      }
      const op = classifyTransition(lastUrlState, next)
      lastUrlState = next
      if (op === 'none') return
      const url = serializeState(next)
      if (op === 'push') {
        window.history.pushState({}, '', url)
      } else {
        window.history.replaceState({}, '', url)
      }
    })
  }

  /** Apply a parsed UrlState into the live signals without echoing back out. */
  const applyUrlState = (next: UrlState): void => {
    suppressUrlWrite = true
    batch(() => {
      setDest(next.dest)
      setRouteFacet(next.facetId)
      setLens(next.lens)
      setSelected(next.sel)
      setDetailTab(next.tab)
      setQuery(next.q)
      setLayout(next.layout)
    })
    queueMicrotask(() => {
      suppressUrlWrite = false
    })
  }

  const hydrateFromLocation = (pathname: string, search: string): void => {
    applyUrlState(parseLocation(pathname, search))
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('popstate', () => {
      hydrateFromLocation(window.location.pathname, window.location.search)
    })
  }

  // ── Navigation ───────────────────────────────────────────────────────────
  const goInbox = (): void => {
    batch(() => {
      setDest('inbox')
      setSelected(null)
    })
  }

  const goBrowse = (facetId?: string | null, sel?: string | null): void => {
    batch(() => {
      setDest('browse')
      if (facetId !== undefined) setRouteFacet(facetId)
      setSelected(sel ?? null)
    })
  }

  const drill = (rootId: string, title: string): void => {
    // Seed the ancestry cache so the breadcrumb resolves without an RPC:
    // the drilled facet's parent is whatever the graph says (fall back to
    // the current scope root).
    const known = untrack(graph)?.byId.get(rootId)
    if (!ancestryCache.has(rootId)) {
      ancestryCache.set(rootId, {
        id: rootId,
        title,
        parentId: known?.parentId ?? untrack(current).rootId,
      })
    }
    // Drill-from-search: when a query is active, the new history entry must
    // have scope advanced AND q + selection cleared (URL-1 semantics carried
    // forward). One batch -> one URL write classified as push.
    batch(() => {
      setDest('browse')
      setRouteFacet(rootId)
      setSelected(null)
      if (untrack(query).length > 0) setQuery('')
    })
  }

  const navigateTo = (idx: number): void => {
    const frames = untrack(scope)
    const target = frames[idx]
    if (!target) return
    batch(() => {
      setRouteFacet(target.rootId)
      setSelected(null)
    })
  }

  const expandFacet = async (id: string): Promise<void> => {
    const cur = graph()
    if (!cur) return
    // Skip if children already present in the current graph.
    const hasKids = cur.nodes.some((n) => n.parentId === id)
    if (hasKids) return

    try {
      const subtree = await loadGraph(conn, { rootId: id, maxDepth: 1 })
      for (const n of subtree.nodes) {
        if (!ancestryCache.has(n.id)) {
          ancestryCache.set(n.id, { id: n.id, title: n.title, parentId: n.parentId })
        }
      }
      const merged = mergeGraph(cur, subtree)
      setGraph(merged)
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[trak] expandFacet failed', id, err)
    }
  }

  return {
    dest,
    scope,
    current,
    graph,
    loading,
    loadError,
    query,
    lens,
    selected,
    detailTab,
    layout,
    treemapGraph,
    treemapLoading,
    setQuery,
    setLens,
    setSelected,
    setDetailTab,
    setLayout,
    goInbox,
    goBrowse,
    drill,
    navigateTo,
    expandFacet,
    resolveChain: chainOf,
    hydrateFromLocation,
  }
}
