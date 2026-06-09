// Reactive scope state shared by every view (graph / list / board / tree).
//
// Owns the breadcrumb scope stack, the loaded graph for the current scope,
// the search query, the active view kind, the focused facet id, and the
// graph layout choice. All views subscribe to the same signals so switching
// views is instantaneous — no reload, no flicker.
//
// URL sync (URL-3): on construction, the store hydrates from
// window.location.search and then subscribes its own changes back to the
// History API. A suppress flag guards against the popstate -> store ->
// pushState feedback loop. The store also exposes hydrateFromUrl(...) so
// App can wire popstate without re-implementing the parse path.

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
import type { LayoutKind } from './layouts'
import {
  parseUrl,
  serializeState,
  classifyTransition,
  applyDrillFromSearch,
  defaultUrlState,
  type UrlState,
} from './url-state'

export interface ScopeFrame {
  rootId: string | null // null = workspace root (all root facets + their children)
  title: string
}

export type ViewKind = 'graph' | 'board' | 'list' | 'tree' | 'treemap' | 'flow' | 'inbox'

export interface ScopeStore {
  scope: Accessor<ScopeFrame[]>
  current: Accessor<ScopeFrame>
  graph: Accessor<GraphData | null>
  loading: Accessor<boolean>
  loadError: Accessor<string | null>
  query: Accessor<string>
  view: Accessor<ViewKind>
  focused: Accessor<string | null>
  /** The facet id the user has chosen as the focal point of the flow view.
   *  Other views also write here on click so switching to flow always has a
   *  recently-clicked facet as the focal point. Null = no focal selected. */
  focal: Accessor<string | null>
  /** Active graph-view layout algorithm. Lifted into the store (URL-3) so it
   *  can participate in URL sync without piping signals through component
   *  props. GraphView reads from here. */
  layout: Accessor<LayoutKind>
  /** Full-subtree graph used exclusively by the treemap view. Null until the
   *  view is selected (we don't pay the load cost up front). */
  treemapGraph: Accessor<GraphData | null>
  treemapLoading: Accessor<boolean>

  setQuery: (q: string) => void
  setView: (v: ViewKind) => void
  setFocused: (id: string | null) => void
  setFocal: (id: string | null) => void
  setLayout: (l: LayoutKind) => void

  /** Drill into a facet (push scope). */
  drill: (rootId: string, title: string) => void
  /** Pop back to a specific frame in the breadcrumb. */
  navigateTo: (idx: number) => void
  /** Lazy-load children of a facet into the current graph (no scope change). */
  expandFacet: (id: string) => Promise<void>
  /** Re-hydrate all URL-tracked signals from a query string WITHOUT
   *  triggering a history write. Called on popstate. */
  hydrateFromUrl: (search: string) => void
}

/** Build a ScopeFrame array from the URL's drilled-scope ids. The workspace
 *  frame (rootId=null) is always implicit and prepended. The id is used as
 *  the placeholder title until the real facet title is known via loadGraph. */
function framesFromUrlScope(scope: readonly string[]): ScopeFrame[] {
  const frames: ScopeFrame[] = [{ rootId: null, title: 'workspace' }]
  for (const id of scope) {
    frames.push({ rootId: id, title: id })
  }
  return frames
}

/** Inverse: extract the drilled-scope ids from the live frames (drop the
 *  implicit workspace root). */
function urlScopeFromFrames(frames: readonly ScopeFrame[]): string[] {
  return frames.filter((f) => f.rootId !== null).map((f) => f.rootId as string)
}

export function createScopeStore(conn: TrakConnection): ScopeStore {
  // ── Boot: parse URL once, before signals subscribe to themselves ────────
  // Reading window.location synchronously here means createScopeStore is
  // browser-only; tests that need a non-browser store should mock window.
  const initial: UrlState =
    typeof window !== 'undefined' ? parseUrl(window.location.search) : defaultUrlState()

  const [scope, setScope] = createSignal<ScopeFrame[]>(framesFromUrlScope(initial.scope))
  const [graph, setGraph] = createSignal<GraphData | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [loadError, setLoadError] = createSignal<string | null>(null)
  const [query, setQuery] = createSignal(initial.q)
  const [view, setView] = createSignal<ViewKind>(initial.view)
  const [focused, setFocused] = createSignal<string | null>(null)
  const [focal, setFocal] = createSignal<string | null>(initial.focal)
  const [layout, setLayout] = createSignal<LayoutKind>(initial.layout)
  const [treemapGraph, setTreemapGraph] = createSignal<GraphData | null>(null)
  const [treemapLoading, setTreemapLoading] = createSignal(false)

  const current = createMemo(() => {
    const s = scope()
    return s[s.length - 1]!
  })

  // Note: focal is intentionally NOT reset on scope change. The flow view's
  // contract is "show me the dependency neighborhood of the most recently
  // selected facet" — that facet may live anywhere in the workspace and
  // doesn't need to be in the currently scoped graph for the flow walker
  // to traverse from it. Users clear focal explicitly via the flow view.

  // Reload whenever the scope changes. View switches do NOT reload — they
  // just toggle which component reads the signals.
  createEffect(() => {
    const s = current()
    setLoading(true)
    setLoadError(null)
    setGraph(null)
    void (async () => {
      try {
        // maxDepth: 0 → "constellation at the current scope". walkRoots /
        // walkChildren return only the direct children of the current scope
        // (and the scope root itself when one is set). This keeps the graph
        // view to ~14–18 nodes per scope so labels stay readable and zoom
        // feels intentional. Drilling reloads with the new scope.
        const g = await loadGraph(conn, {
          rootId: s.rootId ?? undefined,
          maxDepth: 0,
        })
        // After load, upgrade any placeholder frame title (initially the raw
        // facet id from URL hydration) to the real title from the graph.
        // Guard with title===rootId so we only upgrade once and don't loop
        // the load effect (current() depends on scope()).
        if (s.rootId && s.title === s.rootId) {
          // Search the loaded graph for the rootId — loadGraph adds the
          // root facet itself when called with rootId.
          const realNode = g.byId.get(s.rootId)
          if (realNode && realNode.title !== s.rootId) {
            // Use untrack-style: the effect re-runs because current() will
            // change reference, but loadGraph rootId stays the same so the
            // re-load is a no-op cache miss. Acceptable cost for getting a
            // readable breadcrumb. If this becomes a hotspot, move titles
            // to a separate Map signal that the Breadcrumb consults.
            setScope((prev) =>
              prev.map((f) =>
                f.rootId === s.rootId && f.title === s.rootId
                  ? { ...f, title: realNode.title }
                  : f,
              ),
            )
          }
        }
        // eslint-disable-next-line no-console
        console.log(
          '[trak] scope',
          s.title,
          '→',
          g.nodes.length,
          'nodes,',
          g.edges.length,
          'edges',
        )
        setGraph(g)
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoading(false)
      }
    })()
  })

  // Treemap loader: walks the full subtree under the current scope. Only runs
  // when the treemap view is active so we don't pay the round-trip cost
  // (currently ~900 nodes / multi-second load) for users who never look at it.
  // Reloads on scope change OR view-change-into-treemap.
  createEffect(() => {
    if (view() !== 'treemap') return
    const s = current()
    setTreemapLoading(true)
    setTreemapGraph(null)
    const t0 = performance.now()
    void (async () => {
      try {
        const g = await loadFullSubtree(conn, s.rootId)
        // eslint-disable-next-line no-console
        console.log(
          '[trak/treemap] scope',
          s.title,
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

  // ── URL sync (URL-3) ────────────────────────────────────────────────────
  // Build the current canonical UrlState from store signals. This is the
  // single source of truth for "what should the URL be right now".
  const currentUrlState = (): UrlState => ({
    scope: urlScopeFromFrames(scope()),
    view: view(),
    focal: focal(),
    q: query(),
    layout: layout(),
  })

  // Suppress flag: when true, the store -> URL effect does not write history.
  // Set during popstate-driven hydration so we don't echo the popstate back
  // out as a pushState/replaceState. Reset by the caller (or via the flag's
  // owner) after the hydration write completes.
  let suppressUrlWrite = false

  // Track the previous UrlState so classifyTransition can compare.
  // Initialized to the boot-hydrated state; the first effect run will see
  // the same values and classify as 'none' (so no extra history op).
  // Wrap in untrack so reading the signals here doesn't subscribe whatever
  // owner is running createScopeStore (e.g. an outer createMemo) to these
  // signals — that would re-run the owner whenever a URL-tracked signal
  // changes and dispose the entire store.
  let lastUrlState: UrlState = untrack(() => currentUrlState())

  if (typeof window !== 'undefined') {
    // Canonicalize the boot URL: if the user landed on a non-canonical query
    // string (e.g. ?view=invalid or extra params we ignore), replace it with
    // our canonical serialization. Use replaceState — boot is not a navigation.
    const canonical = serializeState(lastUrlState)
    const desired = canonical || window.location.pathname
    if (desired !== window.location.pathname + window.location.search) {
      window.history.replaceState({}, '', desired)
    }

    // Effect: every signal change recomputes UrlState and writes history per
    // classifyTransition. Suppressed during popstate hydration.
    createEffect(() => {
      const next = currentUrlState()
      if (suppressUrlWrite) {
        lastUrlState = next
        return
      }
      const op = classifyTransition(lastUrlState, next)
      lastUrlState = next
      if (op === 'none') return
      const qs = serializeState(next)
      const url = qs || window.location.pathname
      if (op === 'push') {
        window.history.pushState({}, '', url)
      } else {
        window.history.replaceState({}, '', url)
      }
    })
  }

  /** Apply a parsed UrlState into the live signals. Wraps the writes in
   *  batch() and the suppress flag so the store -> URL effect doesn't fire
   *  back out. Used by hydrateFromUrl (popstate). */
  const applyUrlState = (next: UrlState): void => {
    suppressUrlWrite = true
    batch(() => {
      // Rebuild scope frames from URL ids. Preserve existing titles where
      // ids overlap so the breadcrumb doesn't flash to ids unnecessarily.
      const existingByRoot = new Map<string | null, ScopeFrame>()
      for (const f of untrack(scope)) existingByRoot.set(f.rootId, f)

      const nextFrames: ScopeFrame[] = [
        existingByRoot.get(null) ?? { rootId: null, title: 'workspace' },
      ]
      for (const id of next.scope) {
        const existing = existingByRoot.get(id)
        nextFrames.push(existing ?? { rootId: id, title: id })
      }
      setScope(nextFrames)
      setView(next.view)
      setFocal(next.focal)
      setQuery(next.q)
      setLayout(next.layout)
    })
    // Reset the flag in a microtask so the just-fired effect (which reads
    // the new signals) sees suppress=true and bails. createEffect schedules
    // synchronously but reads happen during the same tick batch flush, so
    // resetting on the next microtask is safe.
    queueMicrotask(() => {
      suppressUrlWrite = false
    })
  }

  const hydrateFromUrl = (search: string): void => {
    applyUrlState(parseUrl(search))
  }

  // Wire popstate ourselves (instead of asking App to do it). One listener
  // per store instance; cleaned up implicitly by Solid because the closure
  // captures only locals.
  if (typeof window !== 'undefined') {
    window.addEventListener('popstate', () => {
      hydrateFromUrl(window.location.search)
    })
  }

  // ── Drill / navigate ────────────────────────────────────────────────────
  const drill = (rootId: string, title: string): void => {
    // Drill-from-search: when a query is active, the new history entry must
    // have scope advanced AND q + focal cleared (URL-1 epic). Apply all four
    // changes in one batch so the URL effect fires once with classify=push
    // (scope changed).
    const hadQuery = untrack(query).length > 0
    batch(() => {
      setScope([...untrack(scope), { rootId, title }])
      setFocused(null)
      if (hadQuery) {
        setQuery('')
        setFocal(null)
      }
    })
  }

  const navigateTo = (idx: number): void => {
    setScope(untrack(scope).slice(0, idx + 1))
    setFocused(null)
  }

  const expandFacet = async (id: string): Promise<void> => {
    const current = graph()
    if (!current) return
    // Skip if children already present in the current graph.
    const hasKids = current.nodes.some((n) => n.parentId === id)
    if (hasKids) return

    try {
      const subtree = await loadGraph(conn, { rootId: id, maxDepth: 1 })
      const merged = mergeGraph(current, subtree)
      setGraph(merged)
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[trak] expandFacet failed', id, err)
    }
  }

  // applyDrillFromSearch is exported from url-state for symmetric testing
  // even though we apply the same semantics inline above. Reference it here
  // to keep the import meaningful for callers that might compose UrlStates
  // outside the live store.
  void applyDrillFromSearch

  return {
    scope,
    current,
    graph,
    loading,
    loadError,
    query,
    view,
    focused,
    focal,
    layout,
    treemapGraph,
    treemapLoading,
    setQuery,
    setView,
    setFocused,
    setFocal,
    setLayout,
    drill,
    navigateTo,
    expandFacet,
    hydrateFromUrl,
  }
}
