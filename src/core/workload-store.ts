// Reactive store for the trak facet forest — every non-archived root,
// Workload first-class (TE-11: "I would like workload in trak to actually
// show everything").
//
// Owns: root discovery (facet.list), the flat facet map (a UNION across
// every loaded root's subtree), the edge list, the expansion set, the
// selection, the canvas tree root, the archived filter, per-facet note
// counts, and all user-gesture writes (notes, machine-request meta,
// archive).
//
// Data loading strategy (mind RPC counts — the inbox work proved memoized
// patterns at 456 facets):
//   * Root discovery is ONE facet.list(null) call — root summaries with
//     status + child_count. Archived roots are excluded (they stay behind
//     nothing: dead trees don't load).
//   * The Workload subtree loads EAGERLY at boot exactly as before: ONE
//     facet.grep("", parent_id=root) call returns the ENTIRE subtree as
//     full facets (title, status, parentId, meta incl. the machine_request
//     bag, body). The boot path gained only the (cheaper-than-the-old
//     grep-discovery) list call.
//   * Every OTHER root loads LAZILY on first use (navigator expand, dossier
//     visit, canvas root switch) via the same one-grep-per-root bulk load,
//     merged into the union map. Lazy-load over one combined fetch keeps
//     the Workload home exactly as fast as the single-root app.
//   * depends_on edges via facet.links(id, "out") per subtree node, run
//     through a small concurrency pool over the multiplexed WS. Fired in
//     the background after the tree paints; edges fade in. TE-17: every
//     edge write is a COVERAGE-TRACKED SCOPED MERGE (core/edge-coverage.ts)
//     — "replace edges from the ids I fetched, keep the rest" — so
//     concurrent fetches commute; ensureEdges(ids, maxAge) is the guarantee
//     the dossier (fetch-on-focus cohort) and the canvas (visible set)
//     call before laying anything out.
//   * note counts via discuss.list(id, limit=1) — comment_list carries
//     `total` — fetched lazily for nodes the user can currently see.
//   * No polling, and the wire pushes NOTHING on facet creation (TE-15
//     diagnosis in core/freshness.ts): the global refresh re-runs root
//     discovery + the bulk load for every loaded root; per-root freshness
//     rides on a staleness clock — expanding/visiting a loaded root older
//     than ROOT_STALE_MS refetches just that root in the background, and
//     the navigator carries a per-root ↻.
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
  depthLimitedIds,
  maxTreeDepth,
  visibleEdges,
  visibleRelatesEdges,
  pruneOpenMulti,
  rerootIndex,
  chainOf,
  ancestorsToReveal,
  subtreeIds,
  isTerminalStatus,
  type DagNode,
  type DagEdge,
  type DagIndex,
  type VisibleEdge,
  type RelatesEdge,
} from './dag'
import { dagLens, filterMode, lensPasses, lensIndex, collapseThroughHidden } from './lens'
import { liveRoots, pickWorkloadRootId, orderRoots, type RootSummary } from './roots'
import { isStale, mergeRootSubtree, rootOfNode } from './freshness'
import {
  idsNeedingEdges,
  mergeEdgesFor,
  pruneEdgesTo,
  pruneCoverageTo,
  EDGE_STALE_MS,
} from './edge-coverage'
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
  /** The WORKLOAD root id (the home tree). */
  rootId: Accessor<string | null>
  loadError: Accessor<string | null>
  loading: Accessor<boolean>
  /** Edge fetch still in flight (tree already painted). */
  edgesLoading: Accessor<boolean>

  // ── Edge coverage (TE-17) ────────────────────────────────────────────────
  /** Per-facet outgoing-links coverage: id → when its links last landed.
   *  Edge writes are scoped merges keyed on this, so concurrent fetches
   *  commute (the boot wipe is structurally impossible now). */
  edgeCoverage: Accessor<ReadonlyMap<string, number>>
  /** Facet ids with an outgoing-links fetch currently in flight — the
   *  dossier derives its "loading dependency edges…" state from this. */
  edgePending: Accessor<ReadonlySet<string>>
  /** GUARANTEE outgoing links for `ids` are loaded and at most `maxAgeMs`
   *  old (default Infinity = ensure once). Covered-and-fresh ids cost zero
   *  RPC; in-flight ids are never double-fetched. The dossier calls this
   *  fetch-on-focus for its cohort; the canvas for its visible set. */
  ensureEdges: (ids: readonly string[], maxAgeMs?: number) => Promise<void>

  // ── Multi-root surface (TE-11) ───────────────────────────────────────────
  /** Every non-archived root, Workload first (facet.list summaries). */
  roots: Accessor<RootSummary[]>
  /** Roots whose subtrees are in the union map. */
  loadedRoots: Accessor<Set<string>>
  /** Roots with a subtree fetch in flight. */
  loadingRoots: Accessor<Set<string>>
  /** Load a root's subtree on first use (idempotent; concurrent-safe).
   *  TE-15: an already-loaded root older than ROOT_STALE_MS refetches in
   *  the background (the wire pushes nothing on facet creation — see
   *  core/freshness.ts — so expand/visit is the freshness trigger). */
  ensureRoot: (rootId: string) => Promise<void>
  /** Refetch one loaded root's subtree NOW (the per-root ↻ affordance):
   *  creations/updates merge in, server-side deletions drop out. */
  refreshRoot: (rootId: string) => Promise<void>
  /** TEST HOOK: age a root's freshness clock so suites can exercise the
   *  staleness path without waiting out the TTL. */
  markRootStale: (rootId: string) => void
  /** Deep-link support: resolve an unknown facet's containing root (walking
   *  parent ids over RPC) and load that root's subtree. */
  ensureDossierContext: (id: string) => Promise<void>
  /** The canvas tree root override (null = Workload, the default). */
  dagRoot: Accessor<string | null>
  /** The canvas tree root, resolved (dagRoot ?? rootId). */
  dagRootId: Accessor<string | null>
  /** Switch the canvas tree (normalizes Workload back to null, lazy-loads
   *  the target root). */
  setDagRoot: (rootId: string | null) => void
  /** The root facet containing `id` in the loaded union (null if unknown). */
  rootOf: (id: string) => string | null

  /** UNION index over every loaded root (rootId = the Workload root). */
  index: Accessor<DagIndex | null>
  /** The union index re-rooted at the canvas tree root. */
  dagIndex: Accessor<DagIndex | null>
  edges: Accessor<DagEdge[]>
  /** Ids visible on the canvas given the canvas root + open + archived.
   *  When a finite nesting-depth limit is set (see dagDepth) this is instead
   *  the whole tree clipped to that many containment levels. */
  visible: Accessor<Set<string>>
  /** Nesting-depth limit for the canvas: a finite N renders only nodes within
   *  N containment levels of the root (auto-revealed, open set ignored);
   *  Infinity = the existing open-driven "All" view (the default). Session-
   *  local (localStorage), never in the URL. */
  dagDepth: Accessor<number>
  setDagDepth: (d: number) => void
  /** The deepest containment level under the current canvas root — the "All"
   *  ceiling the depth picker offers (root's direct children = 1). */
  maxDepth: Accessor<number>
  /** depends_on edges with both endpoints visible, minus hidden ones. */
  shownEdges: Accessor<VisibleEdge[]>
  /** relates_to edges with both endpoints visible — dimmed decoration. */
  shownRelates: Accessor<RelatesEdge[]>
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

/** Discover roots at runtime via facet.list; the Workload root is the
 *  non-archived root titled "Workload" (core/roots.ts). Never hardcoded in
 *  code — an env override (VITE_WORKLOAD_ROOT) is the only shortcut. */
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
  const [roots, setRoots] = createSignal<RootSummary[]>([])
  const [loadedRoots, setLoadedRoots] = createSignal<Set<string>>(new Set())
  const [loadingRoots, setLoadingRoots] = createSignal<Set<string>>(new Set())
  const [dagRootRaw, setDagRootRaw] = createSignal<string | null>(initial.root)
  const [loadError, setLoadError] = createSignal<string | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [facets, setFacets] = createSignal<Map<string, DagNode>>(new Map())
  const [edges, setEdges] = createSignal<DagEdge[]>([])
  // TE-17 edge coverage: id → when its outgoing links last landed; plus the
  // ids with a links() fetch in flight (the dedup guard AND the dossier's
  // loading state).
  const [edgeCoverage, setEdgeCoverage] = createSignal<Map<string, number>>(new Map())
  const [edgePending, setEdgePending] = createSignal<Set<string>>(new Set())
  const edgesLoading = createMemo(() => edgePending().size > 0)
  const [view, setView] = createSignal<View>(initial.view)
  const [doc, setDoc] = createSignal<string | null>(initial.doc)
  const [open, setOpen] = createSignal<string[]>(initial.open)
  const [selected, setSelected] = createSignal<string | null>(initial.sel)
  const [showArchived, setShowArchived] = createSignal(initial.showArchived)
  const [hiddenEdges, setHiddenEdges] = createSignal<string[]>(initial.hidden)
  const [zoom, setZoomRaw] = createSignal<number>(initial.zoom)
  const setZoom = (z: number): void => void setZoomRaw(clampZoom(z))

  // Nesting-depth limit (session-local, NOT URL-tracked — deep links are
  // unaffected, same discipline as the dossier's TE-12 depth choice). The
  // stored token 'all' (or anything non-numeric/missing) maps to Infinity,
  // preserving the open-driven default for first-time and legacy sessions.
  const DAG_DEPTH_KEY = 'trak-ui.dag-depth'
  const readStoredDagDepth = (): number => {
    try {
      const v =
        typeof localStorage !== 'undefined' ? localStorage.getItem(DAG_DEPTH_KEY) : null
      if (v === null || v === 'all') return Infinity
      const n = Number.parseInt(v, 10)
      return Number.isFinite(n) && n >= 1 ? n : Infinity
    } catch {
      return Infinity
    }
  }
  const [dagDepth, setDagDepthRaw] = createSignal<number>(readStoredDagDepth())
  const setDagDepth = (d: number): void => {
    const next = Number.isFinite(d) ? Math.max(1, Math.floor(d)) : Infinity
    setDagDepthRaw(next)
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(DAG_DEPTH_KEY, Number.isFinite(next) ? String(next) : 'all')
      }
    } catch {
      // Storage refused (private mode / quota) — the signal still holds it.
    }
  }
  const [noteCounts, setNoteCounts] = createSignal<Map<string, number>>(new Map())
  const [hoverNode, setHoverNode] = createSignal<string | null>(null)
  const [hoverEdge, setHoverEdge] = createSignal<string | null>(null)

  const index = createMemo<DagIndex | null>(() => {
    const rid = rootId()
    if (!rid) return null
    // Edges fold sibling depends_on topology into childrenOf order (TE-6);
    // before they land (background fetch) the order is plain createdAt.
    // The map is the UNION across every loaded root — childrenOf/byId are
    // root-agnostic, rootId steers the default (Workload) walks.
    return buildIndex([...facets().values()], rid, edges())
  })

  // The canvas tree root (TE-11): the dagRoot override, Workload otherwise.
  const dagRootId = createMemo<string | null>(() => dagRootRaw() ?? rootId())

  const dagIndex = createMemo<DagIndex | null>(() => {
    const idx = index()
    const rid = dagRootId()
    if (!idx || !rid) return null
    const base = rerootIndex(idx, rid)
    // TE-16 hide-mode: an active lens PRUNES the canvas tree itself —
    // failing nodes leave the layout (every layout mode walks this index,
    // so the DAG re-lays-out smaller for free); kept descendants reparent
    // to the nearest kept ancestor. Fade mode renders everything and dims
    // in the view layer instead.
    if (filterMode() !== 'hide' || dagLens() === 'all') return base
    const lens = dagLens()
    const blk = blocked()
    return lensIndex(base, (n) => lensPasses(lens, n, blk), edges())
  })

  const openSet = createMemo(() => new Set(open()))

  const visible = createMemo<Set<string>>(() => {
    const idx = dagIndex()
    if (!idx) return new Set<string>()
    const depth = dagDepth()
    // Finite depth = the "dial down from All" view: the whole tree clipped to
    // N levels, auto-revealed (open set ignored). Infinity keeps the existing
    // open-driven walk so the default behavior is byte-identical.
    if (Number.isFinite(depth)) return depthLimitedIds(idx, showArchived(), depth)
    return visibleIds(idx, openSet(), showArchived())
  })

  // The "All" ceiling the picker offers (deepest level under the canvas root).
  const maxDepth = createMemo<number>(() => {
    const idx = dagIndex()
    return idx ? maxTreeDepth(idx, showArchived()) : 0
  })

  const hiddenSet = createMemo(() => new Set(hiddenEdges()))

  // Resolution order (TE-6): recomputes when edges land OR any facet's
  // status changes (applyFacet routes status flips through the facets map,
  // so a dependency completing flips its dependents live).
  const blocked = createMemo<Set<string>>(() => blockedIds(facets(), edges()))

  // TE-16 hide-mode: dashed ELIDED edges between visible nodes whose
  // depends_on chain runs through lens-hidden nodes — the execution order
  // survives the shrink ("there is a path, not a direct edge").
  const shownElided = createMemo<VisibleEdge[]>(() => {
    if (filterMode() !== 'hide' || dagLens() === 'all') return []
    const idx = index()
    const rid = dagRootId()
    if (!idx || !rid) return []
    const lens = dagLens()
    const blk = blocked()
    const scope = subtreeIds(rerootIndex(idx, rid), rid)
    const hidden = new Set<string>()
    for (const id of scope) {
      const n = idx.byId.get(id)
      if (n && !lensPasses(lens, n, blk)) hidden.add(id)
    }
    if (hidden.size === 0) return []
    const vis = visible()
    const hid = hiddenSet()
    const out: VisibleEdge[] = []
    for (const e of collapseThroughHidden(edges(), scope, hidden)) {
      if (e.elided !== true) continue
      if (!vis.has(e.fromId) || !vis.has(e.toId)) continue
      const key = `${e.toId}->${e.fromId}`
      if (hid.has(key)) continue
      const upstream = idx.byId.get(e.toId)
      out.push({
        key,
        upstreamId: e.toId,
        downstreamId: e.fromId,
        blocking: !isTerminalStatus(upstream?.status ?? ''),
        elided: true,
      })
    }
    return out
  })

  const shownEdges = createMemo<VisibleEdge[]>(() => {
    const idx = dagIndex()
    if (!idx) return []
    const hid = hiddenSet()
    const base = visibleEdges(idx, edges(), visible()).filter((e) => !hid.has(e.key))
    const el = shownElided()
    return el.length > 0 ? [...base, ...el] : base
  })

  // relates_to edges between visible nodes — dimmed decoration (TE-11).
  const shownRelates = createMemo<RelatesEdge[]>(() => visibleRelatesEdges(edges(), visible()))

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

  /** ONE facet.list(null) call: every root as a summary with status +
   *  child_count. Archived roots are dropped here — dead trees don't load. */
  const discoverRoots = async (): Promise<RootSummary[]> => {
    const all: RootSummary[] = []
    for await (const ev of conn.facet.list(null) as AsyncGenerator<TrakEvent>) {
      if (ev.type === 'facet_summary') {
        all.push({ id: ev.id, title: ev.title, status: ev.status, childCount: ev.childCount })
      }
    }
    return liveRoots(all)
  }

  /** ONE grep per root: the entire subtree (root facet included) as full
   *  facets. */
  const fetchSubtree = async (rid: string): Promise<Map<string, DagNode>> => {
    const out = new Map<string, DagNode>()
    for await (const ev of conn.facet.grep('', rid, null) as AsyncGenerator<TrakEvent>) {
      if (ev.type === 'search_result') {
        const n = facetToNode(ev.facet)
        out.set(n.id, n)
      }
    }
    return out
  }

  const pruneOpenNow = (): void => {
    const idx = untrack(index)
    if (!idx) return
    const ridSet = [untrack(dagRootId), ...untrack(loadedRoots)].filter(
      (r): r is string => !!r,
    )
    setOpen(pruneOpenMulti(idx, [...new Set(ridSet)], untrack(open), untrack(showArchived)))
  }

  /**
   * GUARANTEE outgoing links for `ids` are loaded and at most `maxAgeMs`
   * old (TE-17). Covered-and-fresh ids cost zero RPC; in-flight ids are
   * never double-fetched. Writes are SCOPED merges — "replace edges FROM
   * the ids I just fetched, keep everything else" — so concurrent calls
   * commute: the old wholesale `setEdges(found)` replace is what let the
   * slow boot-time whole-union fetch clobber a lazy root's freshly
   * appended edges (the PLEXUS-FLOW flat-row defect).
   */
  const ensureEdges = async (ids: readonly string[], maxAgeMs = Infinity): Promise<void> => {
    const want = idsNeedingEdges(
      untrack(edgeCoverage),
      untrack(edgePending),
      ids,
      maxAgeMs,
      Date.now(),
    )
    if (want.length === 0) return
    setEdgePending((prev) => {
      const next = new Set(prev)
      for (const id of want) next.add(id)
      return next
    })
    try {
      const found: DagEdge[] = []
      const ok = new Set<string>()
      await pool(want, 8, async (id) => {
        try {
          for await (const ev of conn.facet.links(id, 'outgoing', null) as AsyncGenerator<TrakEvent>) {
            if (ev.type === 'link_detail' || ev.type === 'link_created') {
              const e = ev.edge as Edge
              found.push({ fromId: e.fromId, toId: e.toId, kind: e.kind })
            }
          }
          ok.add(id)
        } catch {
          // Per-facet links() failure is non-fatal — the id stays
          // UNCOVERED so the next ensure retries it.
        }
      })
      if (ok.size > 0) {
        // Edges from a stream that died mid-flight don't count as truth.
        setEdges((prev) => mergeEdgesFor(prev, ok, found.filter((e) => ok.has(e.fromId))))
        const now = Date.now()
        setEdgeCoverage((prev) => {
          const next = new Map(prev)
          for (const id of ok) next.set(id, now)
          return next
        })
      }
    } finally {
      setEdgePending((prev) => {
        const next = new Set(prev)
        for (const id of want) next.delete(id)
        return next
      })
    }
  }

  // ── Lazy per-root loading (TE-11) ─────────────────────────────────────────
  // Chosen over one combined multi-tree fetch: the Workload boot path stays
  // exactly one grep (not slower), and the Portfolio's 66 entries / the spec
  // registry's docs cost nothing until first visited.
  const inFlightRoots = new Map<string, Promise<void>>()
  // TE-15 freshness clock: when each loaded root's subtree last landed.
  const rootLoadedAt = new Map<string, number>()

  const ensureRoot = (rid: string): Promise<void> => {
    if (untrack(loadedRoots).has(rid)) {
      // TE-15 fallback freshness: the wire pushes nothing on facet creation
      // (core/freshness.ts has the diagnosis), so expanding/visiting a root
      // whose subtree is older than the TTL refetches it in the background.
      if (isStale(rootLoadedAt.get(rid), Date.now())) void refreshRoot(rid)
      return Promise.resolve()
    }
    const existing = inFlightRoots.get(rid)
    if (existing) return existing
    const p = (async () => {
      setLoadingRoots((s) => new Set(s).add(rid))
      try {
        const m = await fetchSubtree(rid)
        if (m.size === 0) return // unknown/empty root — nothing to merge
        setFacets((prev) => {
          const next = new Map(prev)
          for (const [k, v] of m) next.set(k, v)
          return next
        })
        setLoadedRoots((prev) => new Set(prev).add(rid))
        rootLoadedAt.set(rid, Date.now())
        // Edges for the new subtree land in the background — a scoped
        // merge per id (TE-17), immune to concurrent whole-union fetches.
        void ensureEdges([...m.keys()])
      } catch (err) {
        // Non-fatal: the navigator section just stays unloaded; a retry is
        // another expand/visit away.
        console.error('[trak/store] root load failed:', rid, err)
      } finally {
        setLoadingRoots((s) => {
          const n = new Set(s)
          n.delete(rid)
          return n
        })
        inFlightRoots.delete(rid)
      }
    })()
    inFlightRoots.set(rid, p)
    return p
  }

  /** Refetch ONE loaded root's subtree (TE-15): the staleness path and the
   *  navigator's per-root ↻ both land here. Creations/updates merge into
   *  the union map, server-side deletions drop out (mergeRootSubtree).
   *  Edges: ensureEdges fetches exactly the never-covered (new) ids here —
   *  same RPC budget as before — while links wired LATER between known
   *  facets are healed by the dossier/canvas fetch-on-focus TTL (TE-17). */
  const refreshRoot = (rid: string): Promise<void> => {
    if (!untrack(loadedRoots).has(rid)) return ensureRoot(rid)
    const existing = inFlightRoots.get(rid)
    if (existing) return existing
    const p = (async () => {
      setLoadingRoots((s) => new Set(s).add(rid))
      try {
        const m = await fetchSubtree(rid)
        // A successful subtree grep always contains the root itself — empty
        // means the stream died. Keep the loaded tree.
        if (m.size === 0) return
        setFacets((prev) => mergeRootSubtree(prev, rid, m))
        rootLoadedAt.set(rid, Date.now())
        // Deleted facets may have been open/selected — prune.
        pruneOpenNow()
        void ensureEdges([...m.keys()])
      } catch (err) {
        // Non-fatal: the tree the user sees stays; the next trigger retries.
        console.error('[trak/store] root refresh failed:', rid, err)
      } finally {
        setLoadingRoots((s) => {
          const n = new Set(s)
          n.delete(rid)
          return n
        })
        inFlightRoots.delete(rid)
      }
    })()
    inFlightRoots.set(rid, p)
    return p
  }

  const markRootStale = (rid: string): void => {
    rootLoadedAt.set(rid, 0)
    // Staleness means "re-verify everything about this root on next use" —
    // age the subtree's EDGE coverage too, so the fetch-on-focus TTL
    // (TE-17) refetches links, not just facets.
    const m = untrack(facets)
    setEdgeCoverage((prev) => {
      const next = new Map(prev)
      for (const id of prev.keys()) {
        if (rootOfNode(m, id) === rid) next.set(id, 0)
      }
      return next
    })
  }

  let refreshSeq = 0
  const refresh = async (): Promise<void> => {
    const seq = ++refreshSeq
    setLoading(true)
    setLoadError(null)
    try {
      const live = await discoverRoots()
      if (seq !== refreshSeq) return
      const wl = ENV_ROOT ?? pickWorkloadRootId(live)
      if (!wl) {
        setRootState('missing')
        return
      }
      setRoots(orderRoots(live, wl))
      setRootId(wl)
      // Reload every root that was already loaded (plus Workload) so a
      // refresh refreshes what the user can currently see — never less.
      const keep = [...untrack(loadedRoots)].filter(
        (r) => r === wl || live.some((s) => s.id === r),
      )
      const want = [...new Set([wl, ...keep])]
      const next = new Map<string, DagNode>()
      for (const rid of want) {
        const m = await fetchSubtree(rid)
        if (seq !== refreshSeq) return
        // A successful subtree grep ALWAYS contains the root facet itself —
        // an empty map means the stream died mid-flight (e.g. the socket
        // cycled under it). Keep the previous tree instead of wiping it.
        if (m.size === 0) {
          throw new Error(`tree fetch for ${rid} returned nothing — keeping the loaded tree`)
        }
        for (const [k, v] of m) next.set(k, v)
      }
      // Commit. FUNCTIONAL merges (TE-17): a root loaded CONCURRENTLY while
      // this refresh was in flight (cold deep-link → ensureRoot landing
      // mid-boot) must survive — the old wholesale setFacets/setLoadedRoots
      // wiped it.
      const wantSet = new Set(want)
      setFacets((prev) => {
        const out = new Map(next)
        for (const [id, n] of prev) {
          if (out.has(id)) continue
          const r = rootOfNode(prev, id)
          if (r && !wantSet.has(r)) out.set(id, n)
        }
        return out
      })
      setLoadedRoots((prev) => new Set([...want, ...[...prev].filter((r) => !wantSet.has(r))]))
      const now = Date.now()
      for (const rid of want) rootLoadedAt.set(rid, now)
      setRootState('ready')
      // Drop open/selected entries that no longer resolve.
      pruneOpenNow()
      // Edges land in the background — tree paints first. Prune edge state
      // to the live union (deleted facets fall out), then force-refresh
      // links for the refetched trees (maxAge 0 = the refresh button means
      // "re-read the world"); concurrently loaded roots keep their fresh
      // coverage untouched.
      const liveIds = new Set(untrack(facets).keys())
      setEdges((prev) => pruneEdgesTo(prev, liveIds))
      setEdgeCoverage((prev) => pruneCoverageTo(prev, liveIds))
      void ensureEdges([...next.keys()], 0)
      // A deep-linked canvas root (?root=) loads lazily after the home tree.
      const want2 = untrack(dagRootRaw)
      if (want2 && want2 !== wl) void ensureRoot(want2)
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

  // ── Canvas tree root (TE-11) ──────────────────────────────────────────────
  const setDagRoot = (rid: string | null): void => {
    const wl = untrack(rootId)
    const norm = rid && rid !== wl ? rid : null
    setDagRootRaw(norm)
    if (norm) void ensureRoot(norm)
  }

  // A deep link may carry ?root=<the workload id> — normalize to null once
  // discovery names the Workload root, so the default round-trips to /dag.
  createEffect(() => {
    const wl = rootId()
    if (wl && dagRootRaw() === wl) setDagRootRaw(null)
  })

  /** The root facet containing `id` in the loaded union (cycle-safe). */
  const rootOf = (id: string): string | null => {
    const idx = untrack(index)
    if (!idx) return null
    const seen = new Set<string>()
    let cur = idx.byId.get(id)
    while (cur) {
      if (!cur.parentId) return cur.id
      if (seen.has(cur.id)) return null
      seen.add(cur.id)
      cur = idx.byId.get(cur.parentId)
    }
    return null
  }

  // ── Deep-link context (TE-11): /f/<id> into an unloaded root ─────────────
  // Walk parent ids over RPC until a root, then load that root's subtree so
  // the dossier gets its children/context/crumbs — not just the lone facet.
  const fetchParentLink = async (
    id: string,
  ): Promise<{ id: string; parentId: string | null } | null> => {
    for await (const ev of conn.facet.get(id) as AsyncGenerator<TrakEvent>) {
      if (ev.type === 'facet_detail') {
        return { id: ev.facet.id, parentId: ev.facet.parentId ?? null }
      }
      if (ev.type === 'error') return null
    }
    return null
  }

  const ensureDossierContext = async (id: string): Promise<void> => {
    if (untrack(facets).has(id)) return
    let cur = id
    for (let hop = 0; hop < 32; hop++) {
      const f = await fetchParentLink(cur)
      if (!f) return
      if (!f.parentId) {
        // `cur` is a root. Load it unless it's the Workload (boot owns that).
        if (f.id !== untrack(rootId)) await ensureRoot(f.id)
        return
      }
      cur = f.parentId
    }
  }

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

  // Fetch counts for whatever just became visible — and GUARANTEE the
  // visible cohort's dependency edges (TE-17): the canvas never lays out a
  // set whose links were skipped/wiped, and a stale cohort (links wired
  // after the facets were first seen) heals on the TTL.
  createEffect(() => {
    const ids = [...visible()]
    if (ids.length > 0) {
      ensureNoteCounts(ids)
      void ensureEdges(ids, EDGE_STALE_MS)
    }
  })

  // ── URL sync (history machinery carried over from the old scope-store) ──
  const currentUrlState = (): UrlState => ({
    view: view(),
    doc: doc(),
    root: dagRootRaw(),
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
      setDagRootRaw(next.root && next.root !== untrack(rootId) ? next.root : null)
      setSelected(next.sel)
      setOpen(next.open)
      setHiddenEdges(next.hidden)
      setShowArchived(next.showArchived)
      setZoomRaw(next.zoom)
    })
    // Popstate onto a non-Workload canvas root: make sure its tree is here.
    const r = untrack(dagRootRaw)
    if (r) void ensureRoot(r)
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
    const idx = dagIndex()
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
  // The canvas follows the facet's TREE (TE-11): jumping to a Portfolio
  // entry switches the canvas root so the selection is actually visible.
  const openInDag = (id: string): void => {
    const owner = rootOf(id)
    batch(() => {
      setView('dag')
      setSelected(id)
      if (owner) setDagRoot(owner)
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
    // TE-15: a dossier visit is a freshness trigger — if the facet's root
    // is loaded but stale, refetch it in the background. Unknown ids skip
    // (the deep-link path loads their root fresh anyway).
    const owner = id ? rootOf(id) : untrack(rootId)
    if (owner && untrack(loadedRoots).has(owner) && isStale(rootLoadedAt.get(owner), Date.now())) {
      void refreshRoot(owner)
    }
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
    if (!untrack(showArchived)) pruneOpenNow()
  }

  return {
    session,
    rootState,
    rootId,
    loadError,
    loading,
    edgesLoading,
    edgeCoverage,
    edgePending,
    ensureEdges,
    roots,
    loadedRoots,
    loadingRoots,
    ensureRoot,
    refreshRoot,
    markRootStale,
    ensureDossierContext,
    dagRoot: dagRootRaw,
    dagRootId,
    setDagRoot,
    rootOf,
    index,
    dagIndex,
    edges,
    visible,
    dagDepth,
    setDagDepth,
    maxDepth,
    shownEdges,
    shownRelates,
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
