// Reactive scope state shared by every view (graph / list / board / tree).
//
// Owns the breadcrumb scope stack, the loaded graph for the current scope,
// the search query, the active view kind, and the focused facet id. All
// views subscribe to the same signals so switching views is instantaneous —
// no reload, no flicker.

import { createSignal, createMemo, createEffect, type Accessor } from 'solid-js'
import { loadGraph, loadFullSubtree, mergeGraph, type GraphData } from './graph'
import type { TrakConnection } from './connection'

export interface ScopeFrame {
  rootId: string | null // null = workspace root (all root facets + their children)
  title: string
}

export type ViewKind = 'graph' | 'board' | 'list' | 'tree' | 'treemap' | 'flow'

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
  /** Full-subtree graph used exclusively by the treemap view. Null until the
   *  view is selected (we don't pay the load cost up front). */
  treemapGraph: Accessor<GraphData | null>
  treemapLoading: Accessor<boolean>

  setQuery: (q: string) => void
  setView: (v: ViewKind) => void
  setFocused: (id: string | null) => void
  setFocal: (id: string | null) => void

  /** Drill into a facet (push scope). */
  drill: (rootId: string, title: string) => void
  /** Pop back to a specific frame in the breadcrumb. */
  navigateTo: (idx: number) => void
  /** Lazy-load children of a facet into the current graph (no scope change). */
  expandFacet: (id: string) => Promise<void>
}

export function createScopeStore(conn: TrakConnection): ScopeStore {
  const [scope, setScope] = createSignal<ScopeFrame[]>([
    { rootId: null, title: 'workspace' },
  ])
  const [graph, setGraph] = createSignal<GraphData | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [loadError, setLoadError] = createSignal<string | null>(null)
  const [query, setQuery] = createSignal('')
  const [view, setView] = createSignal<ViewKind>('graph')
  const [focused, setFocused] = createSignal<string | null>(null)
  const [focal, setFocal] = createSignal<string | null>(null)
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

  const drill = (rootId: string, title: string): void => {
    setScope([...scope(), { rootId, title }])
    setFocused(null)
  }

  const navigateTo = (idx: number): void => {
    setScope(scope().slice(0, idx + 1))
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
    treemapGraph,
    treemapLoading,
    setQuery,
    setView,
    setFocused,
    setFocal,
    drill,
    navigateTo,
    expandFacet,
  }
}
