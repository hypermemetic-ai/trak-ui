// Reactive store for the Workload execution DAG — the app's only view.
//
// Owns: root discovery, the flat facet map for the Workload subtree, the
// depends_on edge list, the expansion set, the selection, the archived
// filter, per-facet note counts, and all user-gesture writes (notes,
// machine-request meta, archive).
//
// Data loading strategy (mind RPC counts — the inbox work proved memoized
// patterns at 456 facets):
//   * ONE facet.grep("", parent_id=root) call returns the ENTIRE subtree as
//     full facets (title, status, parentId, meta incl. the machine_request
//     bag, body). One RPC instead of a facet.list walk that returns
//     summaries WITHOUT meta and would still need a get() per node for the
//     badges. Rendering stays progressive (boxes materialize on expand);
//     loading is bulk.
//   * depends_on edges via facet.links(id, "out") per subtree node, run
//     through a small concurrency pool over the multiplexed WS. Fired in
//     the background after the tree paints; edges fade in.
//   * note counts via discuss.list(id, limit=1) — comment_list carries
//     `total` — fetched lazily for nodes the user can currently see.
//   * No polling: a manual refresh re-runs the bulk load.
//
// URL sync: hydrates from window.location on construction, writes back via
// pushState (open-set changes = navigation) / replaceState (sel, hid, arch, z); a
// suppress flag guards the popstate -> store -> pushState loop. Carried
// over from the pre-dag scope-store machinery.

import {
  createSignal,
  createMemo,
  createEffect,
  batch,
  untrack,
  type Accessor,
} from 'solid-js'
import type { TrakConnection } from './connection'
import type { SessionStore } from './session'
import { errorFromTrakEvent } from './session'
import type { TrakEvent, Facet, Edge } from '../lib/trak/refs/types'
import { extractData } from '../lib/trak/rpc'
import {
  buildIndex,
  blockedIds,
  visibleIds,
  visibleEdges,
  pruneOpen,
  chainOf,
  ancestorsToReveal,
  type DagNode,
  type DagEdge,
  type DagIndex,
  type VisibleEdge,
} from './dag'
import {
  parseLocation,
  serializeState,
  classifyTransition,
  defaultUrlState,
  type UrlState,
  type View,
} from './url-state'
import { clampZoom } from './zoom'

export type RootState = 'discovering' | 'ready' | 'missing' | 'error'

export interface WorkloadStore {
  /** App-wide session-expiry state — write call sites route auth-required
   *  failures here instead of rendering the raw backend string. */
  session: SessionStore

  rootState: Accessor<RootState>
  rootId: Accessor<string | null>
  loadError: Accessor<string | null>
  loading: Accessor<boolean>
  /** Edge fetch still in flight (tree already painted). */
  edgesLoading: Accessor<boolean>

  index: Accessor<DagIndex | null>
  edges: Accessor<DagEdge[]>
  /** Ids visible on the canvas given open + archived filter. */
  visible: Accessor<Set<string>>
  /** depends_on edges with both endpoints visible, minus hidden ones. */
  shownEdges: Accessor<VisibleEdge[]>
  /** Ids with at least one OPEN dependency (TE-6 resolution order):
   *  a depends_on target that is not terminal (done/superseded/canceled).
   *  Everything else with a non-terminal status reads as ready/next. */
  blocked: Accessor<Set<string>>

  /** Which destination is showing: the dossier (primary), the DAG canvas,
   *  or the approval inbox. */
  view: Accessor<View>
  setView: (v: View) => void
  /** Dossier facet id (/f/<id>); null = the Workload root's dossier. */
  doc: Accessor<string | null>
  /** Navigate to a facet's dossier (TE-8). null (or the root id itself)
   *  lands on the Workload root's dossier at "/". */
  openDossier: (id: string | null) => void
  /** Cross-navigation: land on the DAG with `id` selected (the ancestor
   *  auto-reveal expands the containment chain so the node is visible). */
  openInDag: (id: string) => void

  open: Accessor<string[]>
  openSet: Accessor<Set<string>>
  selected: Accessor<string | null>
  showArchived: Accessor<boolean>
  /** Edge keys (`up->down`) the user clicked away, in hide order. */
  hiddenEdges: Accessor<string[]>
  /** DAG canvas zoom factor (clamped 0.2–2; persisted via ?z=). */
  zoom: Accessor<number>
  setZoom: (z: number) => void
  noteCounts: Accessor<Map<string, number>>

  /** Hover state for dependency-neighborhood highlighting. */
  hoverNode: Accessor<string | null>
  hoverEdge: Accessor<string | null>
  setHoverNode: (id: string | null) => void
  setHoverEdge: (key: string | null) => void

  setSelected: (id: string | null) => void
  setShowArchived: (v: boolean) => void
  /** Hide a rendered depends_on edge (persisted via ?hid=). */
  hideEdge: (key: string) => void
  /** Bring one hidden edge back. */
  unhideEdge: (key: string) => void
  /** Bring every hidden edge back. */
  restoreHiddenEdges: () => void
  /** Expand a node's children in place (no-op if already open). */
  expand: (id: string) => void
  /** Collapse a box (and any boxes nested inside it). */
  collapse: (id: string) => void
  toggleOpen: (id: string) => void

  node: (id: string) => DagNode | undefined
  ancestry: (id: string) => DagNode[]

  /** Re-run discovery + bulk load (manual refresh; no polling). */
  refresh: () => Promise<void>
  /** Lazily fetch note counts for ids we don't know yet. */
  ensureNoteCounts: (ids: readonly string[]) => void

  // ── User-gesture writes (authorized by the click itself) ────────────────
  addNote: (facetId: string, body: string) => Promise<void>
  /** The USER toggling this is the authorization for a machine to pick up
   *  the work — meta_extra.machine_request via facet.update. */
  setMachineRequest: (facetId: string, requested: boolean) => Promise<void>
  archive: (facetId: string) => Promise<void>

  /** Apply a server-updated facet to the local map (e.g. an inbox approve
   *  flipping pending -> ready keeps the DAG node's status in sync). */
  applyFacet: (f: Facet) => void

  /** Re-hydrate URL-tracked signals from a location (popstate path). */
  hydrateFromLocation: (pathname: string, search: string) => void
}

/** Discover the Workload root at runtime: grep title "Workload", demand the
 *  workload tag on a non-archived root facet. Never hardcoded in code — an
 *  env override (VITE_WORKLOAD_ROOT) is the only shortcut. */
const ENV_ROOT: string | null =
  (typeof import.meta !== 'undefined' &&
    (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_WORKLOAD_ROOT) ||
  null

function facetToNode(f: Facet): DagNode {
  return {
    id: f.id,
    title: f.title,
    status: f.status,
    parentId: f.parentId ?? null,
    body: f.body ?? null,
    meta: (f.meta ?? {}) as unknown as Record<string, unknown>,
    owner: f.owner,
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
  }
}

/** Run async jobs over a worker pool (the WS multiplexes; ~8 in flight keeps
 *  edge loading fast without flooding the stream). */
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

export function createWorkloadStore(conn: TrakConnection, session: SessionStore): WorkloadStore {
  const initial: UrlState =
    typeof window !== 'undefined'
      ? parseLocation(window.location.pathname, window.location.search)
      : defaultUrlState()

  const [rootState, setRootState] = createSignal<RootState>('discovering')
  const [rootId, setRootId] = createSignal<string | null>(null)
  const [loadError, setLoadError] = createSignal<string | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [edgesLoading, setEdgesLoading] = createSignal(false)
  const [facets, setFacets] = createSignal<Map<string, DagNode>>(new Map())
  const [edges, setEdges] = createSignal<DagEdge[]>([])
  const [view, setView] = createSignal<View>(initial.view)
  const [doc, setDoc] = createSignal<string | null>(initial.doc)
  const [open, setOpen] = createSignal<string[]>(initial.open)
  const [selected, setSelected] = createSignal<string | null>(initial.sel)
  const [showArchived, setShowArchived] = createSignal(initial.showArchived)
  const [hiddenEdges, setHiddenEdges] = createSignal<string[]>(initial.hidden)
  const [zoom, setZoomRaw] = createSignal<number>(initial.zoom)
  const setZoom = (z: number): void => void setZoomRaw(clampZoom(z))
  const [noteCounts, setNoteCounts] = createSignal<Map<string, number>>(new Map())
  const [hoverNode, setHoverNode] = createSignal<string | null>(null)
  const [hoverEdge, setHoverEdge] = createSignal<string | null>(null)

  const index = createMemo<DagIndex | null>(() => {
    const rid = rootId()
    if (!rid) return null
    // Edges fold sibling depends_on topology into childrenOf order (TE-6);
    // before they land (background fetch) the order is plain createdAt.
    return buildIndex([...facets().values()], rid, edges())
  })

  const openSet = createMemo(() => new Set(open()))

  const visible = createMemo<Set<string>>(() => {
    const idx = index()
    if (!idx) return new Set<string>()
    return visibleIds(idx, openSet(), showArchived())
  })

  const hiddenSet = createMemo(() => new Set(hiddenEdges()))

  // Resolution order (TE-6): recomputes when edges land OR any facet's
  // status changes (applyFacet routes status flips through the facets map,
  // so a dependency completing flips its dependents live).
  const blocked = createMemo<Set<string>>(() => blockedIds(facets(), edges()))

  const shownEdges = createMemo<VisibleEdge[]>(() => {
    const idx = index()
    if (!idx) return []
    const hid = hiddenSet()
    return visibleEdges(idx, edges(), visible()).filter((e) => !hid.has(e.key))
  })

  // ── Hidden edges (click an edge to hide it; ?hid= persists) ─────────────
  // Hiding affects RENDERING only — the layout still ranks with the full
  // edge set, so hiding an edge never reshuffles the graph.
  const hideEdge = (key: string): void => {
    if (untrack(hiddenSet).has(key)) return
    setHiddenEdges([...untrack(hiddenEdges), key])
  }
  const unhideEdge = (key: string): void => {
    setHiddenEdges(untrack(hiddenEdges).filter((k) => k !== key))
  }
  const restoreHiddenEdges = (): void => {
    setHiddenEdges([])
  }

  // ── Root discovery + bulk load ───────────────────────────────────────────

  const discoverRoot = async (): Promise<string | null> => {
    if (ENV_ROOT) return ENV_ROOT
    for await (const ev of conn.facet.grep('^Workload', null, null) as AsyncGenerator<TrakEvent>) {
      if (ev.type === 'search_result') {
        const f = ev.facet
        const tags = (f.meta?.tags ?? []) as string[]
        if (
          !f.parentId &&
          f.status.toLowerCase() !== 'archived' &&
          tags.includes('workload') &&
          tags.includes('root')
        ) {
          return f.id
        }
      }
    }
    return null
  }

  const loadSubtree = async (rid: string): Promise<void> => {
    const next = new Map<string, DagNode>()
    for await (const ev of conn.facet.grep('', rid, null) as AsyncGenerator<TrakEvent>) {
      if (ev.type === 'search_result') {
        const n = facetToNode(ev.facet)
        next.set(n.id, n)
      }
    }
    setFacets(next)
    // Drop open/selected entries that no longer resolve.
    const idx = untrack(index)
    if (idx) setOpen(pruneOpen(idx, untrack(open), untrack(showArchived)))
  }

  const loadEdges = async (rid: string): Promise<void> => {
    setEdgesLoading(true)
    try {
      const ids = [...untrack(facets).keys()].filter((id) => id !== rid)
      const found: DagEdge[] = []
      const seen = new Set<string>()
      await pool(ids, 8, async (id) => {
        try {
          for await (const ev of conn.facet.links(id, 'outgoing', null) as AsyncGenerator<TrakEvent>) {
            if (ev.type === 'link_detail' || ev.type === 'link_created') {
              const e = ev.edge as Edge
              const key = `${e.fromId}|${e.kind}|${e.toId}`
              if (seen.has(key)) continue
              seen.add(key)
              found.push({ fromId: e.fromId, toId: e.toId, kind: e.kind })
            }
          }
        } catch {
          // Per-facet links() failure is non-fatal.
        }
      })
      setEdges(found)
    } finally {
      setEdgesLoading(false)
    }
  }

  let refreshSeq = 0
  const refresh = async (): Promise<void> => {
    const seq = ++refreshSeq
    setLoading(true)
    setLoadError(null)
    try {
      const rid = untrack(rootId) ?? (await discoverRoot())
      if (seq !== refreshSeq) return
      if (!rid) {
        setRootState('missing')
        return
      }
      setRootId(rid)
      await loadSubtree(rid)
      if (seq !== refreshSeq) return
      setRootState('ready')
      // Edges land in the background — tree paints first.
      void loadEdges(rid)
    } catch (err) {
      if (seq !== refreshSeq) return
      setLoadError(err instanceof Error ? err.message : String(err))
      setRootState((s) => (s === 'ready' ? 'ready' : 'error'))
    } finally {
      if (seq === refreshSeq) setLoading(false)
    }
  }

  // Boot: discover + load. If the Workload root doesn't exist yet (the
  // restructure may be landing right now), retry a few times over a few
  // minutes before settling on "missing".
  void (async () => {
    for (let attempt = 0; attempt < 8; attempt++) {
      await refresh()
      if (untrack(rootState) === 'ready') return
      if (untrack(rootState) === 'error') return // surface the error + manual retry
      await new Promise((r) => setTimeout(r, 15_000))
    }
  })()

  // ── Note counts (lazy, memoized) ─────────────────────────────────────────
  const countsInFlight = new Set<string>()
  const ensureNoteCounts = (ids: readonly string[]): void => {
    const have = untrack(noteCounts)
    const want = ids.filter((id) => !have.has(id) && !countsInFlight.has(id))
    if (want.length === 0) return
    for (const id of want) countsInFlight.add(id)
    void pool(want, 8, async (id) => {
      let total = 0
      try {
        for await (const ev of conn.discuss.list(id, 1, 0) as AsyncGenerator<TrakEvent>) {
          if (ev.type === 'comment_list') total = ev.total
        }
      } catch {
        // Leave unknown; a later ensure can retry.
        countsInFlight.delete(id)
        return
      }
      setNoteCounts((prev) => {
        const next = new Map(prev)
        next.set(id, total)
        return next
      })
    })
  }

  // Fetch counts for whatever just became visible.
  createEffect(() => {
    const ids = [...visible()]
    if (ids.length > 0) ensureNoteCounts(ids)
  })

  // ── URL sync (history machinery carried over from the old scope-store) ──
  const currentUrlState = (): UrlState => ({
    view: view(),
    doc: doc(),
    sel: selected(),
    open: open(),
    hidden: hiddenEdges(),
    showArchived: showArchived(),
    zoom: zoom(),
  })

  let suppressUrlWrite = false
  let lastUrlState: UrlState = untrack(() => currentUrlState())

  if (typeof window !== 'undefined') {
    // Canonicalize the boot URL (legacy /inbox, /b/<id>, v1 queries -> v3).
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
      if (op === 'push') window.history.pushState({}, '', url)
      else window.history.replaceState({}, '', url)
    })

    window.addEventListener('popstate', () => {
      hydrateFromLocation(window.location.pathname, window.location.search)
    })
  }

  const applyUrlState = (next: UrlState): void => {
    suppressUrlWrite = true
    batch(() => {
      setView(next.view)
      setDoc(next.doc)
      setSelected(next.sel)
      setOpen(next.open)
      setHiddenEdges(next.hidden)
      setShowArchived(next.showArchived)
      setZoomRaw(next.zoom)
    })
    queueMicrotask(() => {
      suppressUrlWrite = false
    })
  }

  function hydrateFromLocation(pathname: string, search: string): void {
    applyUrlState(parseLocation(pathname, search))
  }

  // ── Selection reveals its containment chain ──────────────────────────────
  // Selecting a node whose ancestors are collapsed (deep links, popstate)
  // auto-expands the path up to Workload — additive only, nothing ever
  // collapses. Guarded per selection so collapsing an ancestor of the
  // current selection doesn't fight the user.
  let lastRevealedSel: string | null = null
  createEffect(() => {
    const idx = index()
    const sel = selected()
    if (!idx || !sel || sel === lastRevealedSel) return
    // The index exists before the bulk load lands (rootId set, facets
    // empty) — don't latch the guard until the selection resolves, so the
    // reveal still fires once the tree is actually here.
    if (!idx.byId.has(sel)) return
    lastRevealedSel = sel
    const add = ancestorsToReveal(idx, untrack(openSet), sel)
    if (add.length > 0) setOpen([...untrack(open), ...add])
  })

  // ── Expansion ────────────────────────────────────────────────────────────
  const expand = (id: string): void => {
    if (untrack(openSet).has(id)) return
    setOpen([...untrack(open), id])
  }

  const collapse = (id: string): void => {
    const idx = untrack(index)
    if (!idx) return
    // Closing a box also closes boxes nested inside it (their ids stay out
    // of the URL so a reopened box starts collapsed one level deep).
    const doomed = new Set<string>([id])
    let grew = true
    const cur = untrack(open)
    while (grew) {
      grew = false
      for (const oid of cur) {
        if (doomed.has(oid)) continue
        const n = idx.byId.get(oid)
        let p = n?.parentId
        while (p) {
          if (doomed.has(p)) {
            doomed.add(oid)
            grew = true
            break
          }
          p = idx.byId.get(p)?.parentId ?? null
        }
      }
    }
    setOpen(cur.filter((oid) => !doomed.has(oid)))
  }

  const toggleOpen = (id: string): void => {
    if (untrack(openSet).has(id)) collapse(id)
    else expand(id)
  }

  // ── Cross-navigation (inbox/dossier -> DAG) ──────────────────────────────
  const openInDag = (id: string): void => {
    batch(() => {
      setView('dag')
      setSelected(id)
    })
  }

  // ── Dossier navigation (TE-8) ─────────────────────────────────────────────
  // The Workload root's dossier is canonical at "/" — navigating to the root
  // id itself normalizes to doc=null so the default state round-trips.
  const openDossier = (id: string | null): void => {
    batch(() => {
      setView('dossier')
      setDoc(id && id !== untrack(rootId) ? id : null)
    })
  }

  // ── Lookups ──────────────────────────────────────────────────────────────
  const node = (id: string): DagNode | undefined => facets().get(id)

  const ancestry = (id: string): DagNode[] => {
    const idx = index()
    if (!idx) return []
    return chainOf(idx, id)
  }

  // ── Writes (user-gesture-driven) ─────────────────────────────────────────
  const applyUpdatedFacet = (f: Facet): void => {
    const n = facetToNode(f)
    setFacets((prev) => {
      const next = new Map(prev)
      next.set(n.id, n)
      return next
    })
  }

  const addNote = async (facetId: string, body: string): Promise<void> => {
    for await (const ev of conn.discuss.comment(body, facetId, null) as AsyncGenerator<TrakEvent>) {
      if (ev.type === 'error') throw errorFromTrakEvent(ev)
    }
    setNoteCounts((prev) => {
      const next = new Map(prev)
      next.set(facetId, (next.get(facetId) ?? 0) + 1)
      return next
    })
  }

  const setMachineRequest = async (facetId: string, requested: boolean): Promise<void> => {
    // The typed facet client doesn't surface meta_extra yet — use the raw
    // RPC layer (Layer 1), which the generated client is built on.
    const stream = conn.rpc.call('facet.update', {
      id: facetId,
      meta_extra: { machine_request: requested },
    })
    for await (const ev of extractData<TrakEvent>(stream)) {
      if (ev.type === 'facet_updated') applyUpdatedFacet(ev.facet)
      if (ev.type === 'error') throw errorFromTrakEvent(ev)
    }
  }

  const archive = async (facetId: string): Promise<void> => {
    for await (const ev of conn.facet.update(facetId, null, 'archived', null) as AsyncGenerator<TrakEvent>) {
      if (ev.type === 'facet_updated') applyUpdatedFacet(ev.facet)
      if (ev.type === 'error') throw errorFromTrakEvent(ev)
    }
    // If the archived subtree contained open boxes / the selection, prune.
    const idx = untrack(index)
    if (idx && !untrack(showArchived)) {
      setOpen(pruneOpen(idx, untrack(open), false))
    }
  }

  return {
    session,
    rootState,
    rootId,
    loadError,
    loading,
    edgesLoading,
    index,
    edges,
    visible,
    shownEdges,
    blocked,
    view,
    setView,
    doc,
    openDossier,
    openInDag,
    open,
    openSet,
    selected,
    showArchived,
    hiddenEdges,
    zoom,
    setZoom,
    noteCounts,
    hoverNode,
    hoverEdge,
    setHoverNode,
    setHoverEdge,
    setSelected,
    setShowArchived,
    hideEdge,
    unhideEdge,
    restoreHiddenEdges,
    expand,
    collapse,
    toggleOpen,
    node,
    ancestry,
    refresh,
    ensureNoteCounts,
    addNote,
    setMachineRequest,
    archive,
    applyFacet: applyUpdatedFacet,
    hydrateFromLocation,
  }
}
