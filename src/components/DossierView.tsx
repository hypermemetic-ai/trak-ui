// The Dossier — the app's PRIMARY destination (TE-8). Per-scope DOCUMENT
// page adopted from the bake-off winner (trak-gallery/designs/01-dossier.html):
// slim navigator (Workload root → scopes, status dots, collapsible, status-
// group filter footer), breadcrumbs, title header + status/id chip row,
// subtree progress bar, sticky section tabs, the facet BODY as the main
// content (markdown + mermaid), an auto-laid-out Execution DAG of the
// scope's children (dagre, pastel status nodes, distinct edge kinds, hover
// traces, click descends), the Sub-issues list in TE-6 resolution order,
// and a Dependencies prose block with clickable refs.
//
// Live data throughout: the shared WorkloadStore (facets, edges, blocked
// set) + InboxStore (urgent writes) — facet_updated echoes keep everything
// in sync, exactly like the canvas.

import { createSignal, createEffect, createMemo, For, Show, onCleanup } from 'solid-js'
import type { WorkloadStore } from '@core/workload-store'
import type { InboxStore } from '@core/inbox-store'
import type { WorkViewsStore } from '@core/work-views-store'
import { openSpikesInSubtree } from '@core/work-views'
import type { TrakConnection } from '@core/connection'
import {
  renderableChildren,
  isMachineRequested,
  isUrgent,
  isTerminalStatus,
  childCount,
  subtreeIds,
  type DagNode,
  type DagEdge,
} from '@core/dag'
import { EDGE_STALE_MS } from '@core/edge-coverage'
import { dagLens, filterMode, lensPasses, collapseThroughHidden } from '@core/lens'
import { LensBar } from './LensBar'
import {
  STATUS_GROUPS,
  STATUS_GROUP_IDS,
  STATE_LADDER,
  statusGroup,
  statusHex,
  subtreeProgress,
  codeOf,
  shortId,
  layoutScopeDag,
  smoothPath,
  depGroups,
  hasAnyDeps,
  contextScope,
  metaEntries,
  type StatusGroup,
  type DepRef,
  type ScopeDagEdge,
  type ScopeDagLayout,
} from '@core/dossier'
import { layoutSubtreeDag } from '@core/subtree-dag'
import { dagDepth, setDagDepth } from '@core/dag-depth'
import { createSpawnedStore } from '@core/spawned-store'
import { pendingSectionJump, clearSectionJump } from '@core/section-jump'
import type { RootSummary } from '@core/roots'
import type { TrakEvent } from '../lib/trak/refs/types'
import { MarkdownBody } from './MarkdownBody'
import { NotesThread } from './NotesThread'
import { RawFacetDrawer } from './RawFacetDrawer'

/** Edge-kind rendering table (the prototype's KIND map). Marker values are
 *  SUFFIXES — each ScopeDagSvg instance prefixes them with its own marker
 *  namespace so two DAGs on one page never collide on SVG defs ids. */
const EDGE_KIND: Record<
  string,
  { stroke: string; dash: string; label: string; marker: string | null }
> = {
  depends_on: { stroke: '#8a93a6', dash: '', label: 'depends on', marker: 'dep' },
  blocks: { stroke: '#e08585', dash: '', label: 'blocks', marker: 'blk' },
  relates_to: { stroke: '#5b6475', dash: '5,4', label: 'relates', marker: null },
  duplicates: { stroke: '#c39ad6', dash: '2,4', label: 'duplicates', marker: 'dup' },
}
const edgeKind = (kind: string) => EDGE_KIND[kind] ?? EDGE_KIND['relates_to']!
const MARKER_FILL: Record<string, string> = { dep: '#8a93a6', blk: '#e08585', dup: '#c39ad6' }

/**
 * One auto-laid-out scope DAG as SVG — shared by the dossier's Execution DAG
 * (this scope's children) and the Context section (TE-10: the PARENT's
 * execution DAG with a you-are-here marker on the current facet). Owns its
 * hover trace state; geometry comes from layoutScopeDag.
 */
function ScopeDagSvg(props: {
  layout: ScopeDagLayout
  store: WorkloadStore
  /** Resolve a node id to its facet for title/status/hull labels. Defaults
   *  to the WorkloadStore; the SPAWNED DAG passes its own gathered node-set
   *  so provenance facets OUTSIDE the loaded subtree still resolve. */
  nodeOf?: (id: string) => DagNode | undefined
  /** Static class for the <svg> — 'dossier-dag' (children) or
   *  'dossier-ctx-dag' (context). Test selectors scope on it. */
  svgClass: string
  /** SVG defs namespace, e.g. 'dossier-arr' / 'dossier-ctx-arr'. */
  markerPrefix: string
  /** Per-instance node data-attribute name (selector scoping). */
  nodeAttr: 'data-dag-node' | 'data-ctx-node'
  /** The you-are-here facet (context instance only). */
  hereId?: string | null
  passes: (n: DagNode) => boolean
  depState: (n: DagNode) => 'ready' | 'blocked' | null
  subCount: (id: string) => number
  onOpen: (id: string) => void
}) {
  const [hoverId, setHoverId] = createSignal<string | null>(null)
  // Node resolver: the SPAWNED DAG's facets may live outside the WorkloadStore
  // (gathered across the forest), so callers can inject their own lookup.
  const resolve = (id: string): DagNode | undefined =>
    (props.nodeOf ?? ((i: string) => props.store.node(i)))(id)
  // Navigating away swaps the layout — drop any stale hover trace with it.
  createEffect(() => {
    props.layout
    setHoverId(null)
  })

  const hotEdges = createMemo<Set<string>>(() => {
    const h = hoverId()
    if (!h) return new Set<string>()
    const out = new Set<string>()
    for (const e of props.layout.edges) {
      if (e.fromId === h || e.toId === h) out.add(e.key)
    }
    return out
  })

  const hotNodes = createMemo<Set<string>>(() => {
    const h = hoverId()
    if (!h) return new Set<string>()
    const out = new Set<string>([h])
    for (const e of props.layout.edges) {
      if (e.fromId === h) out.add(e.toId)
      if (e.toId === h) out.add(e.fromId)
    }
    return out
  })

  const isHere = (id: string): boolean => props.hereId != null && props.hereId === id

  return (
    <svg
      class={`${props.svgClass} ${hoverId() ? 'hovering' : ''}`}
      width={props.layout.width}
      height={props.layout.height}
      viewBox={`0 0 ${props.layout.width} ${props.layout.height}`}
    >
      <defs>
        <For each={Object.keys(MARKER_FILL)}>
          {(suffix) => (
            <marker
              id={`${props.markerPrefix}-${suffix}`}
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M0,0L10,5L0,10z" fill={MARKER_FILL[suffix]} />
            </marker>
          )}
        </For>
      </defs>
      {/* containment hulls under everything (TE-12 All view) — outermost
          first, so nested hulls paint on top of their parents */}
      <For each={props.layout.hulls ?? []}>
        {(h) => (
          <g
            class={`dossier-hull ${hotNodes().has(h.id) ? 'hl' : ''}`}
            data-hull-id={h.id}
            data-hull-depth={h.depth}
          >
            <rect
              class="dossier-hull-rect"
              x={h.x}
              y={h.y}
              width={h.w}
              height={h.h}
              rx="10"
              fill={
                h.depth % 2 === 0 ? 'rgba(122,134,154,0.07)' : 'rgba(122,134,154,0.045)'
              }
              stroke="rgba(122,134,154,0.32)"
              stroke-width="1"
            />
            <g
              class="dossier-hull-head"
              onMouseEnter={() => setHoverId(h.id)}
              onMouseLeave={() => setHoverId(null)}
              onClick={() => props.onOpen(h.id)}
            >
              <title>
                {resolve(h.id)?.title ?? h.label} — open this scope's dossier
              </title>
              <rect x={h.x} y={h.y} width={h.w} height="20" rx="10" fill="transparent" />
              <circle
                cx={h.x + 12}
                cy={h.y + 11}
                r="3.5"
                fill={statusHex(resolve(h.id)?.status ?? '')}
              />
              <text
                class="dossier-hull-label"
                x={h.x + 21}
                y={h.y + 15}
                font-size="10"
                font-weight="700"
                letter-spacing=".05em"
              >
                {h.label}
              </text>
            </g>
          </g>
        )}
      </For>
      {/* edges under the nodes */}
      <For each={props.layout.edges}>
        {(e: ScopeDagEdge) => {
          const k = edgeKind(e.kind)
          return (
            <g
              class={`dossier-edge ${e.cross ? 'cross' : ''} ${e.elided ? 'elided' : ''} ${
                hotEdges().has(e.key) ? 'hl' : ''
              }`}
              data-edge-from={e.fromId}
              data-edge-to={e.toId}
              data-edge-kind={e.kind}
              data-edge-elided={e.elided ? 'true' : undefined}
            >
              <path
                class="line"
                d={smoothPath(e.points)}
                fill="none"
                stroke={k.stroke}
                stroke-width="1.4"
                stroke-dasharray={e.elided ? '7,5' : k.dash || undefined}
                marker-end={k.marker ? `url(#${props.markerPrefix}-${k.marker})` : undefined}
              />
              <Show when={e.labelX !== null}>
                <text x={e.labelX!} y={e.labelY! + 3} text-anchor="middle">
                  {e.elided ? 'via hidden' : k.label}
                </text>
              </Show>
            </g>
          )
        }}
      </For>
      {/* nodes on top */}
      <For each={props.layout.nodes}>
        {(nd) => {
          const n = (): DagNode | undefined => resolve(nd.id)
          const dim = (): boolean => {
            if (isHere(nd.id)) return false // you-are-here never dims
            const f2 = n()
            return f2 ? !props.passes(f2) : false
          }
          const marker = (): string => {
            const f2 = n()
            if (!f2) return ''
            const d = props.depState(f2)
            return d === 'blocked' ? '⊘ ' : d === 'ready' ? '▸ ' : ''
          }
          return (
            <g
              class={`dossier-gnode ${dim() ? 'dimmed' : ''} ${
                hotNodes().has(nd.id) ? 'hl' : ''
              } ${isHere(nd.id) ? 'dossier-you-are-here' : ''}`}
              {...{ [props.nodeAttr]: nd.id }}
              onMouseEnter={() => setHoverId(nd.id)}
              onMouseLeave={() => setHoverId(null)}
              onClick={() => {
                if (!isHere(nd.id)) props.onOpen(nd.id)
              }}
            >
              <title>
                {n()?.title ?? nd.id} [{n()?.status ?? '?'}]
                {isHere(nd.id) ? ' — you are here' : ''}
              </title>
              <Show when={isHere(nd.id)}>
                {/* TE-10 you-are-here halo: an accent ring offset around the
                    node, independent of (and surviving) the pastel fill. */}
                <rect
                  class="dossier-here-ring"
                  x={nd.x - 4}
                  y={nd.y - 4}
                  width={nd.w + 8}
                  height={nd.h + 8}
                  rx="11"
                  fill="none"
                  stroke="#58a6ff"
                  stroke-width="2"
                />
              </Show>
              <rect
                class="dossier-node-rect"
                x={nd.x}
                y={nd.y}
                width={nd.w}
                height={nd.h}
                rx="8"
                fill={statusHex(n()?.status ?? '')}
                stroke="rgba(0,0,0,.35)"
                stroke-width="1"
              />
              <For each={nd.lines}>
                {(line, i) => (
                  <text
                    x={nd.x + nd.w / 2}
                    y={nd.y + (nd.depth ? 15 : 17) + i() * (nd.depth ? 13 : 14)}
                    text-anchor="middle"
                    font-size={nd.depth ? '10' : '11'}
                    font-weight="600"
                    fill="#111"
                  >
                    {line}
                  </text>
                )}
              </For>
              <text
                x={nd.x + nd.w / 2}
                y={nd.y + nd.h - 7}
                text-anchor="middle"
                font-size={nd.depth ? '7.5' : '8.5'}
                fill="#3d4450"
                letter-spacing=".05em"
              >
                {marker()}
                {(n()?.status ?? '').toUpperCase()}
                {props.subCount(nd.id) > 0 ? ` · ${props.subCount(nd.id)}` : ''}
              </text>
              <Show when={isHere(nd.id)}>
                {/* The badge breaks the ring's top edge — readable over any
                    status pastel (own dark-accent fill + white text). */}
                <g class="dossier-here-pill" pointer-events="none">
                  <rect
                    x={nd.x + nd.w / 2 - 41}
                    y={nd.y - 11}
                    width="82"
                    height="14"
                    rx="7"
                    fill="#1f6feb"
                    stroke="#0d1117"
                    stroke-width="1.5"
                  />
                  <text
                    x={nd.x + nd.w / 2}
                    y={nd.y - 0.5}
                    text-anchor="middle"
                    font-size="7.5"
                    font-weight="700"
                    fill="#ffffff"
                    letter-spacing=".12em"
                  >
                    YOU ARE HERE
                  </text>
                </g>
              </Show>
            </g>
          )
        }}
      </For>
    </svg>
  )
}

export function DossierView(props: {
  store: WorkloadStore
  conn: TrakConnection
  inbox?: InboxStore
  /** TE-23: the tenant-wide work set — backs the "blocked on N decisions"
   *  readiness badge (open/partial spikes in this node's subtree). */
  work?: WorkViewsStore
}) {
  let mainEl: HTMLElement | undefined

  // The document: ?doc from the URL, the Workload root when absent.
  const docId = (): string | null => props.store.doc() ?? props.store.rootId()
  const isRoot = (): boolean => docId() !== null && docId() === props.store.rootId()
  /** Any tree root's dossier (Workload OR another root) — roots skip the
   *  context section, the work toggles, and the archive affordance. */
  const isRootDoc = (): boolean => {
    if (isRoot()) return true
    const f = facet()
    return !!f && !f.parentId
  }

  // ── Fallback fetch for facets outside the loaded subtree (deep links) ────
  const [fetched, setFetched] = createSignal<DagNode | null>(null)
  const [fetchError, setFetchError] = createSignal<string | null>(null)

  const facet = createMemo<DagNode | null>(() => {
    const id = docId()
    if (!id) return null
    const inStore = props.store.node(id)
    if (inStore) return inStore
    const f = fetched()
    return f && f.id === id ? f : null
  })

  createEffect(() => {
    const id = docId()
    setFetchError(null)
    if (!id || props.store.node(id)) return
    let cancelled = false
    // Deep link into an unloaded root (TE-11): resolve the containing root
    // and load its subtree in the background — the dossier upgrades from
    // the lone fetched facet to full children/context/crumbs when it lands.
    void props.store.ensureDossierContext(id)
    void (async () => {
      try {
        for await (const ev of props.conn.facet.get(id) as AsyncGenerator<TrakEvent>) {
          if (cancelled) return
          if (ev.type === 'facet_detail') {
            const f = ev.facet
            setFetched({
              id: f.id,
              title: f.title,
              status: f.status,
              parentId: f.parentId ?? null,
              body: f.body ?? null,
              meta: (f.meta ?? {}) as unknown as Record<string, unknown>,
              owner: f.owner,
              createdAt: f.createdAt,
              updatedAt: f.updatedAt,
            })
            return
          }
          if (ev.type === 'error') {
            setFetchError(ev.message)
            return
          }
        }
      } catch (err) {
        if (cancelled) return
        if (props.store.session.intercept(err)) return
        setFetchError(err instanceof Error ? err.message : String(err))
      }
    })()
    onCleanup(() => {
      cancelled = true
    })
  })

  // ── Derived document data ─────────────────────────────────────────────────
  const chain = createMemo<DagNode[]>(() => {
    const id = docId()
    return id && !isRoot() ? props.store.ancestry(id) : []
  })

  // Children in TE-6 resolution order (the index topo-orders siblings).
  const kids = createMemo<DagNode[]>(() => {
    const id = docId()
    const idx = props.store.index()
    if (!id || !idx) return []
    return renderableChildren(idx, id, props.store.showArchived())
  })

  const progress = createMemo(() => {
    const id = docId()
    const idx = props.store.index()
    if (!id || !idx) return { done: 0, total: 0 }
    return subtreeProgress(idx, id)
  })

  const pct = (): number => {
    const p = progress()
    return p.total > 0 ? Math.round((100 * p.done) / p.total) : 0
  }

  const subCount = (id: string): number => {
    const idx = props.store.index()
    return idx ? childCount(idx, id) : 0
  }

  /** TE-6 resolution marker: open work is blocked (open depends_on target)
   *  or ready; terminal + archived facets carry no marker. */
  const depState = (n: DagNode): 'ready' | 'blocked' | null => {
    const s = n.status.toLowerCase()
    if (s === 'archived' || isTerminalStatus(s)) return null
    return props.store.blocked().has(n.id) ? 'blocked' : 'ready'
  }

  // ── Status-group filter (the navigator footer chips) + TE-16 lens ────────
  const [activeGroups, setActiveGroups] = createSignal<Set<StatusGroup>>(
    new Set(STATUS_GROUP_IDS),
  )
  const passes = (n: DagNode): boolean =>
    activeGroups().has(statusGroup(n.status)) &&
    lensPasses(dagLens(), n, props.store.blocked())

  /** TE-16 hide-mode: a cohort's rendered members plus its edge list with
   *  depends_on chains through hidden members collapsed to dashed elided
   *  edges. `protect` (the you-are-here facet) never hides. Fade mode
   *  returns everything — the view dims via `.dimmed` instead. */
  const hideFiltered = (
    all: readonly DagNode[],
    protect?: string | null,
  ): { kids: readonly DagNode[]; edges: readonly DagEdge[] } => {
    const edges = props.store.edges()
    if (filterMode() !== 'hide') return { kids: all, edges }
    const kept = all.filter((n) => passes(n) || (protect != null && n.id === protect))
    if (kept.length === all.length) return { kids: all, edges }
    const keptIds = new Set(kept.map((n) => n.id))
    const cohort = new Set(all.map((n) => n.id))
    const hidden = new Set([...cohort].filter((id) => !keptIds.has(id)))
    return { kids: kept, edges: collapseThroughHidden(edges, cohort, hidden) }
  }

  const toggleGroup = (g: StatusGroup): void => {
    const cur = new Set(activeGroups())
    if (cur.has(g) && cur.size === 1) {
      // Toggling off the last active group re-enables all (prototype rule).
      setActiveGroups(new Set(STATUS_GROUP_IDS))
      return
    }
    if (cur.has(g)) cur.delete(g)
    else cur.add(g)
    setActiveGroups(cur)
  }

  const groupCounts = createMemo<Record<StatusGroup, number>>(() => {
    const counts = { active: 0, queued: 0, done: 0, closed: 0, partial: 0 }
    const idx = props.store.index()
    if (!idx) return counts
    for (const n of idx.byId.values()) {
      if (!n.parentId) continue // tree roots are containers, not work
      counts[statusGroup(n.status)] += 1
    }
    return counts
  })

  const visKids = createMemo(() => kids().filter(passes))

  // ── Embedded Execution DAG (dagre over the scope's children) ─────────────
  const dagLayout = createMemo(() => {
    const f = hideFiltered(kids())
    return layoutScopeDag(f.kids, f.edges)
  })

  // ── TE-12: depth control — Direct (default) | All (to the leaves) ────────
  // The choice is session-local (module singleton + sessionStorage), never
  // in the URL. The All layout nests soft hulls per parent scope.
  const deepLayout = createMemo(() => {
    if (dagDepth() !== 'all') return null
    const id = docId()
    const idx = props.store.index()
    if (!id || !idx) return null
    return layoutSubtreeDag(
      idx,
      id,
      props.store.edges(),
      props.store.showArchived(),
      // TE-16 hide-mode: filtered-out nodes leave the All view too
      // (containers with passing descendants stay as structure hulls).
      filterMode() === 'hide' ? passes : undefined,
    )
  })
  const activeDagLayout = createMemo(() =>
    dagDepth() === 'all' ? deepLayout() : dagLayout(),
  )
  /** All needs the WHOLE subtree. Roots load as whole-subtree greps, so a
   *  facet present in the union map already has its deep tree; the only gap
   *  is the lone `fetched` fallback while its containing root is still
   *  loading (TE-11 deep links). */
  const deepPending = (): boolean => {
    if (dagDepth() !== 'all') return false
    const id = docId()
    return !!id && !props.store.node(id)
  }
  // Switching to All while only the lone facet is here: (re)trigger the
  // containing-root load — the layout upgrades in place when it lands.
  createEffect(() => {
    if (!deepPending()) return
    const id = docId()
    if (id) void props.store.ensureDossierContext(id)
  })

  // ── Context (TE-10): the PARENT's execution DAG, you-are-here ────────────
  const ctx = createMemo(() => {
    const id = docId()
    const idx = props.store.index()
    if (!id || !idx || isRoot()) return null
    return contextScope(idx, id, props.store.showArchived())
  })

  // contextScope guarantees ≥1 sibling (the facet itself), so this is
  // non-null exactly when ctx() is. Hide-mode never hides you-are-here.
  const ctxLayout = createMemo(() => {
    const c = ctx()
    if (!c) return null
    const f = hideFiltered(c.siblings, docId())
    return layoutScopeDag(f.kids, f.edges)
  })

  // ── TE-17: GUARANTEE the edges this dossier's DAG sections lay out ───────
  // The focused cohort: this facet, its children (Execution DAG), its
  // context siblings + parent (TE-10), and — in the All view — the whole
  // subtree. ensureEdges is coverage-tracked: fresh ids cost zero RPC; a
  // cohort whose links were wired AFTER its facets were first seen heals
  // on the TTL. When edges land, every layout memo re-runs reactively.
  const cohortIds = createMemo<string[]>(() => {
    const id = docId()
    if (!id) return []
    const ids = new Set<string>([id])
    for (const k of kids()) ids.add(k.id)
    const c = ctx()
    if (c) {
      ids.add(c.parent.id)
      for (const s of c.siblings) ids.add(s.id)
    }
    if (dagDepth() === 'all') {
      const idx = props.store.index()
      if (idx) for (const sid of subtreeIds(idx, id)) ids.add(sid)
    }
    return [...ids]
  })
  createEffect(() => {
    const ids = cohortIds()
    if (ids.length > 0) void props.store.ensureEdges(ids, EDGE_STALE_MS)
  })
  /** Any of THIS dossier's cohort still fetching links → loading state. */
  const depsLoading = createMemo<boolean>(() => {
    const pending = props.store.edgePending()
    if (pending.size === 0) return false
    return cohortIds().some((id) => pending.has(id))
  })

  // ── Dependencies prose (this node's own edges, every kind) ───────────────
  const deps = createMemo(() => {
    const id = docId()
    if (!id) return null
    return depGroups(id, props.store.edges(), (other) => !!props.store.node(other))
  })

  // ── CONV-GATHER: what this conversation spawned (provenance-gathered) ─────
  // A conversation facet's work is scattered OUT in the forest and linked back
  // via `meta.conversation`; the parent_id subtree alone renders it ~empty.
  // This gathers the provenance-tagged artifacts via the tenant-wide grep
  // (all statuses, filtered client-side) and the panel renders them grouped by
  // home. Lazy per open facet; home titles resolve through the live store.
  const spawned = createSpawnedStore(props.conn, props.store.session, {
    titleOf: (id) => props.store.node(id)?.title,
  })
  createEffect(() => {
    const id = docId()
    if (id) void spawned.load(id)
  })
  const hasSpawned = createMemo<boolean>(() => spawned.items().length > 0)

  // The SPAWNED set is a DAG, not a list: depends_on/supports/parent edges run
  // among the gathered facets (TE-22 stacks on TE-21, builds depend on spikes,
  // the spike supports the scope). Lay it out through the SAME flat renderer
  // the Execution DAG uses (layoutScopeDag already takes an arbitrary node-set
  // + edge-set), fed the gathered nodes + their inter-edges. Hide-mode drops
  // filtered-out nodes here too. The list stays as a cheap fallback toggle.
  const [spawnedView, setSpawnedView] = createSignal<'dag' | 'list'>('dag')
  const spawnedNodeOf = (id: string): DagNode | undefined =>
    spawned.nodes().find((n) => n.id === id) ?? props.store.node(id)
  const spawnedLayout = createMemo<ScopeDagLayout | null>(() => {
    const nodes = spawned.nodes()
    if (nodes.length === 0) return null
    let kids: readonly DagNode[] = nodes
    let edges: readonly DagEdge[] = spawned.edges()
    if (filterMode() === 'hide') {
      const kept = nodes.filter(passes)
      if (kept.length !== nodes.length) {
        const cohort = new Set(nodes.map((n) => n.id))
        const hidden = new Set([...cohort].filter((id) => !kept.some((k) => k.id === id)))
        kids = kept
        edges = collapseThroughHidden(spawned.edges(), cohort, hidden)
      }
    }
    return layoutScopeDag(kids, edges)
  })

  // TE-23 readiness badge: count of open/partial spikes in THIS node's
  // subtree (the open questions beneath it), drawn from the tenant-wide work
  // set. Parallel to depends_on-blocked. Zero hides the badge.
  const openDecisions = createMemo<number>(() => {
    const id = docId()
    const w = props.work
    if (!id || !w) return 0
    return openSpikesInSubtree(id, w.items())
  })

  // ── Header toggles (TE-5 affordances) + archive ──────────────────────────
  const [actionError, setActionError] = createSignal<string | null>(null)
  const [confirmingArchive, setConfirmingArchive] = createSignal(false)
  const [statusMenuOpen, setStatusMenuOpen] = createSignal(false)
  // TE-24: the "raw" lens — a non-modal side drawer showing this facet's body
  // source + meta. Additive (the Document view is untouched); resets on nav.
  const [rawOpen, setRawOpen] = createSignal(false)
  createEffect(() => {
    docId() // reset transient state on navigation
    setActionError(null)
    setConfirmingArchive(false)
    setStatusMenuOpen(false)
    setRawOpen(false)
    if (mainEl) mainEl.scrollTop = 0
  })

  const machine = (): boolean => {
    const f = facet()
    return f ? isMachineRequested(f.meta) : false
  }

  const toggleMachine = async (): Promise<void> => {
    const f = facet()
    if (!f) return
    const want = !machine()
    setActionError(null)
    const attempt = async (): Promise<void> => {
      try {
        await props.store.setMachineRequest(f.id, want)
        if (!props.store.node(f.id)) {
          setFetched({ ...f, meta: { ...f.meta, machineRequest: want } })
        }
      } catch (err) {
        if (props.store.session.intercept(err, attempt)) return
        setActionError(err instanceof Error ? err.message : String(err))
      }
    }
    await attempt()
  }

  const urgent = (): boolean => {
    const f = facet()
    return f ? isUrgent(f.meta) : false
  }

  const toggleUrgent = async (): Promise<void> => {
    const f = facet()
    const inbox = props.inbox
    if (!f || !inbox) return
    const want = !urgent()
    setActionError(null)
    // Same write path as the panel/inbox (TE-5): one RPC, optimistic inbox
    // move, facet_updated forwarded into the DAG store.
    const ok = await inbox.setUrgent(f.id, want)
    if (ok) {
      if (!props.store.node(f.id)) {
        setFetched({ ...f, meta: { ...f.meta, priority: want ? 'urgent' : '' } })
      }
    } else {
      const st = inbox.urgentState(f.id)
      if (st.kind === 'error') setActionError(st.message)
    }
  }

  const doArchive = async (): Promise<void> => {
    const f = facet()
    if (!f) return
    setActionError(null)
    const attempt = async (): Promise<void> => {
      try {
        await props.store.archive(f.id)
        setConfirmingArchive(false)
        if (!props.store.node(f.id)) setFetched({ ...f, status: 'archived' })
      } catch (err) {
        if (props.store.session.intercept(err, attempt)) return
        setActionError(err instanceof Error ? err.message : String(err))
      }
    }
    await attempt()
  }

  // TE-22: editable facet state — set status via the chip dropdown. Optimistic:
  // applyFacet (in setStatus) flips the live DAG node; if the facet isn't in the
  // store map (lone fetched doc) we patch the fetched signal directly.
  const changeStatus = async (next: string): Promise<void> => {
    const f = facet()
    setStatusMenuOpen(false)
    if (!f || f.status.toLowerCase() === next.toLowerCase()) return
    setActionError(null)
    const attempt = async (): Promise<void> => {
      try {
        await props.store.setStatus(f.id, next)
        if (!props.store.node(f.id)) setFetched({ ...f, status: next })
      } catch (err) {
        if (props.store.session.intercept(err, attempt)) return
        setActionError(err instanceof Error ? err.message : String(err))
      }
    }
    await attempt()
  }

  // Close the status dropdown on any outside click (the chip/menu stop
  // propagation, so a bubbled click means "outside").
  createEffect(() => {
    if (!statusMenuOpen()) return
    const close = (): void => {
      setStatusMenuOpen(false)
    }
    document.addEventListener('click', close)
    onCleanup(() => document.removeEventListener('click', close))
  })

  // ── Navigation helpers ────────────────────────────────────────────────────
  const go = (id: string | null): void => props.store.openDossier(id)

  const scrollToSection = (sectionId: string): void => {
    document.getElementById(sectionId)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  // TE-19: a surface that navigated here asked for a section (the inbox
  // row's "full thread" link → Notes). Consume the one-shot request once
  // the document has rendered; rAF defers past the scroll-reset effect.
  createEffect(() => {
    const sec = pendingSectionJump()
    if (!sec || !facet()) return
    clearSectionJump()
    requestAnimationFrame(() => scrollToSection(sec))
  })

  // ── Navigator (every non-archived root → its scopes; TE-11) ──────────────
  // Per-root expansion overrides; the default is Workload-open, others
  // collapsed. First expansion of a non-Workload root lazy-loads its tree.
  const [navOverrides, setNavOverrides] = createSignal<Map<string, boolean>>(new Map())
  const navExpanded = (rid: string): boolean =>
    navOverrides().get(rid) ?? rid === props.store.rootId()
  const toggleNavRoot = (rid: string): void => {
    const want = !navExpanded(rid)
    setNavOverrides((prev) => new Map(prev).set(rid, want))
    if (want) void props.store.ensureRoot(rid)
  }

  const rootTitle = (): string => {
    const rid = props.store.rootId()
    return (rid && props.store.node(rid)?.title) || 'Workload'
  }

  const navItemsFor = (rid: string): DagNode[] => {
    const idx = props.store.index()
    if (!idx) return []
    return renderableChildren(idx, rid, props.store.showArchived())
  }

  /** Scope count for a root: live children when loaded, the facet.list
   *  summary count before that. */
  const rootCount = (r: RootSummary): number =>
    props.store.loadedRoots().has(r.id) ? navItemsFor(r.id).length : r.childCount

  const otherRoots = createMemo<RootSummary[]>(() =>
    props.store.roots().filter((r) => r.id !== props.store.rootId()),
  )

  // ── Meta row (TE-11: Portfolio entries carry rich meta_extra) ─────────────
  const metaRow = createMemo<[string, string][]>(() =>
    metaEntries((facet()?.meta ?? {}) as Record<string, unknown>),
  )

  // ── Crumbs are root-aware (TE-11) ─────────────────────────────────────────
  // chainOf excludes the WORKLOAD root (it is index.rootId) but includes
  // any other tree's root as the chain head — that head becomes the crumb
  // head; Workload remains the implicit head for its own tree.
  const docRootHead = createMemo<DagNode | null>(() => {
    const head = chain()[0]
    return head && !head.parentId ? head : null
  })
  const crumbTail = createMemo<DagNode[]>(() =>
    docRootHead() ? chain().slice(1) : chain(),
  )

  const DepRefs = (p: { verb: string; refs: DepRef[] }) => (
    <Show when={p.refs.length > 0}>
      <div class="dossier-dep-group">
        <span class="dossier-dep-verb">
          {p.verb} ({p.refs.length})
        </span>
        <For each={p.refs}>
          {(r) => {
            const other = (): DagNode | undefined => props.store.node(r.otherId)
            return (
              <Show
                when={!r.external && other()}
                fallback={
                  <span class="dossier-ref ext" title="outside the Workload subtree">
                    <span class="dossier-dot" style={{ background: '#3a4154' }} />
                    {shortId(r.otherId)} (external)
                  </span>
                }
              >
                {(o) => (
                  <button
                    type="button"
                    class="dossier-ref"
                    data-ref-id={o().id}
                    title={o().title}
                    onClick={() => go(o().id)}
                  >
                    <span class="dossier-dot" style={{ background: statusHex(o().status) }} />
                    {codeOf(o().title)}
                  </button>
                )}
              </Show>
            )
          }}
        </For>
      </div>
    </Show>
  )

  return (
    <div class="dossier">
      {/* ── Slim navigator ─────────────────────────────────────────────── */}
      <aside class="dossier-nav">
        <nav class="dossier-nav-tree">
          <For each={props.store.roots()}>
            {(r) => (
              <div
                class={`dossier-nav-root ${navExpanded(r.id) ? '' : 'collapsed'}`}
                data-root-id={r.id}
              >
                <div class="dossier-nav-root-head">
                  <button
                    type="button"
                    class="dossier-nav-chev"
                    aria-label={navExpanded(r.id) ? 'collapse' : 'expand'}
                    onClick={() => toggleNavRoot(r.id)}
                  >
                    ▼
                  </button>
                  <button
                    type="button"
                    class={`dossier-nav-root-name ${docId() === r.id ? 'active' : ''}`}
                    title={r.title}
                    onClick={() => {
                      void props.store.ensureRoot(r.id)
                      go(r.id)
                    }}
                  >
                    {codeOf(r.title)}
                  </button>
                  <span class="dossier-nav-count">{rootCount(r)}</span>
                  {/* TE-15: per-root refresh — the wire pushes nothing on
                      facet creation, so this (and the staleness clock) is
                      how new facets reach a live session. */}
                  <Show when={props.store.loadedRoots().has(r.id)}>
                    <button
                      type="button"
                      class={`dossier-nav-refresh ${
                        props.store.loadingRoots().has(r.id) ? 'busy' : ''
                      }`}
                      title={`refresh ${r.title}`}
                      aria-label={`refresh ${r.title}`}
                      disabled={props.store.loadingRoots().has(r.id)}
                      onClick={() => void props.store.refreshRoot(r.id)}
                    >
                      ↻
                    </button>
                  </Show>
                </div>
                <Show when={navExpanded(r.id)}>
                  <div class="dossier-nav-items">
                    <Show
                      when={props.store.loadedRoots().has(r.id)}
                      fallback={
                        <div class="dossier-nav-loading">
                          {props.store.loadingRoots().has(r.id) ? 'loading…' : ''}
                        </div>
                      }
                    >
                      <For each={navItemsFor(r.id)}>
                        {(n) => (
                          <button
                            type="button"
                            class={`dossier-nav-item ${docId() === n.id ? 'active' : ''}`}
                            data-nav-id={n.id}
                            title={n.title}
                            onClick={() => go(n.id)}
                          >
                            <span
                              class="dossier-dot"
                              style={{ background: statusHex(n.status) }}
                            />
                            <span class="dossier-nav-label">{codeOf(n.title)}</span>
                            <Show when={subCount(n.id) > 0}>
                              <span class="dossier-nav-kids">{subCount(n.id)}</span>
                            </Show>
                          </button>
                        )}
                      </For>
                    </Show>
                  </div>
                </Show>
              </div>
            )}
          </For>
        </nav>
        <div class="dossier-filters">
          <div class="dossier-filters-label">Status filter</div>
          <div class="dossier-chips-row">
            <For each={STATUS_GROUP_IDS}>
              {(g) => (
                <button
                  type="button"
                  class={`dossier-filter-chip ${activeGroups().has(g) ? 'on' : ''}`}
                  data-group={g}
                  onClick={() => toggleGroup(g)}
                >
                  <span class="dossier-dot" style={{ background: STATUS_GROUPS[g].hex }} />
                  {STATUS_GROUPS[g].label}
                  <span class="dossier-filter-n">{groupCounts()[g]}</span>
                </button>
              )}
            </For>
          </div>
          {/* TE-16: quick lenses + the fade|hide mode (applies to BOTH the
              status filter above and the lens — hide re-lays the DAG out
              smaller, with dashed elided edges through hidden nodes). */}
          <LensBar withMode />
        </div>
      </aside>

      {/* ── Document ───────────────────────────────────────────────────── */}
      <main class="dossier-main" ref={mainEl}>
        <Show
          when={props.store.rootState() === 'ready' || facet()}
          fallback={
            <div class="dossier-doc">
              <Show
                when={props.store.rootState() === 'error'}
                fallback={
                  // TE-21: 'missing' = discovery succeeded but there is no
                  // live home root (e.g. Workload archived and no other live
                  // root resolved). Say so plainly instead of looping on the
                  // "discovering…" text forever. Any live root would have been
                  // picked by pickWorkloadRootId, so 'missing' now genuinely
                  // means an empty/archived home — point at the root strip.
                  <Show
                    when={props.store.rootState() === 'missing'}
                    fallback={<p class="meta">discovering the Workload root…</p>}
                  >
                    <p class="meta">
                      No live home root — every root is archived. Pick a root
                      from the strip above to view it.
                    </p>
                  </Show>
                }
              >
                <p class="error">{props.store.loadError()}</p>
              </Show>
            </div>
          }
        >
          <Show
            when={facet()}
            fallback={
              <div class="dossier-doc">
                <Show when={fetchError()} fallback={<p class="meta">loading…</p>}>
                  <p class="error">{fetchError()}</p>
                </Show>
              </div>
            }
          >
            {(f) => (
              <article class="dossier-doc">
                {/* breadcrumbs */}
                <nav class="dossier-crumbs">
                  <Show
                    when={!isRootDoc()}
                    fallback={
                      <span class="here">{codeOf(facet()?.title ?? rootTitle())}</span>
                    }
                  >
                    {/* Crumb head: the document's OWN tree root (TE-11) —
                        Workload for its tree, the spec/portfolio root for
                        theirs. */}
                    <button
                      type="button"
                      class="crumb"
                      onClick={() => {
                        const head = docRootHead()
                        go(head ? head.id : null)
                      }}
                    >
                      {codeOf(docRootHead()?.title ?? rootTitle())}
                    </button>
                    <For each={crumbTail()}>
                      {(c, i) => (
                        <>
                          <span class="sep">/</span>
                          <Show
                            when={i() < crumbTail().length - 1}
                            fallback={<span class="here">{codeOf(c.title)}</span>}
                          >
                            <button type="button" class="crumb" onClick={() => go(c.id)}>
                              {codeOf(c.title)}
                            </button>
                          </Show>
                        </>
                      )}
                    </For>
                  </Show>
                </nav>

                {/* header */}
                <h1 class="dossier-title">{f().title}</h1>
                <div class="dossier-chip-row">
                  {/* TE-22: editable facet state — click the chip for the
                      state-ladder dropdown; selecting persists via facet.update. */}
                  <div class="dossier-status-edit">
                    <button
                      type="button"
                      class="dossier-chip status dossier-status-chip"
                      style={{ background: statusHex(f().status) }}
                      aria-haspopup="listbox"
                      aria-expanded={statusMenuOpen()}
                      title="change state"
                      onClick={(e) => {
                        e.stopPropagation()
                        setStatusMenuOpen((v) => !v)
                      }}
                    >
                      {f().status}
                      <span class="dossier-status-caret">▾</span>
                    </button>
                    <Show when={statusMenuOpen()}>
                      <ul class="dossier-status-menu" role="listbox">
                        <For each={STATE_LADDER}>
                          {(s) => (
                            <li role="option" aria-selected={f().status.toLowerCase() === s}>
                              <button
                                type="button"
                                class={`dossier-status-option ${f().status.toLowerCase() === s ? 'on' : ''}`}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void changeStatus(s)
                                }}
                              >
                                <span
                                  class="dossier-status-swatch"
                                  style={{ background: statusHex(s) }}
                                />
                                {s}
                              </button>
                            </li>
                          )}
                        </For>
                      </ul>
                    </Show>
                  </div>
                  <span class="dossier-chip">
                    <code>{shortId(f().id)}</code>
                  </span>
                  <span class="dossier-chip">
                    sub-issues <b>{kids().length}</b>
                  </span>
                  {/* TE-23 readiness badge — open questions beneath this node. */}
                  <Show when={openDecisions() > 0}>
                    <span
                      class="dossier-chip dossier-readiness"
                      title="open/partial spikes in this subtree — decisions that must resolve before the work below is clear"
                    >
                      ⊘ blocked on {openDecisions()} decision{openDecisions() === 1 ? '' : 's'}
                    </span>
                  </Show>
                  <Show when={!isRootDoc()}>
                    {/* TE-5: urgent + machine-request toggles live in the
                        header chip row; same write paths as the panel. */}
                    <button
                      type="button"
                      class={`dossier-chip dossier-toggle dossier-urgent-toggle ${urgent() ? 'on' : ''}`}
                      aria-pressed={urgent()}
                      disabled={!props.inbox || props.inbox.urgentState(f().id).kind === 'saving'}
                      title={
                        urgent()
                          ? 'urgent — pinned to the top of the inbox; click to clear'
                          : 'promote to urgent (pinned in the inbox)'
                      }
                      onClick={() => void toggleUrgent()}
                    >
                      ⚑ urgent
                    </button>
                    <button
                      type="button"
                      class={`dossier-chip dossier-toggle dossier-machine-toggle ${machine() ? 'on' : ''}`}
                      aria-pressed={machine()}
                      title={
                        machine()
                          ? 'requested for machine implementation — click to withdraw'
                          : 'request machine implementation'
                      }
                      onClick={() => void toggleMachine()}
                    >
                      ⚙ machine
                    </button>
                    <button
                      type="button"
                      class="dossier-chip dossier-open-canvas"
                      title="jump to the execution-DAG canvas focused on this node"
                      onClick={() => props.store.openInDag(f().id)}
                    >
                      ⤢ view on canvas
                    </button>
                  </Show>
                  {/* TE-24: open the raw lens — body source + pretty meta in a
                      side pop-out. Additive; the Document view stays put. */}
                  <button
                    type="button"
                    class={`dossier-chip dossier-toggle dossier-raw-toggle ${rawOpen() ? 'on' : ''}`}
                    aria-pressed={rawOpen()}
                    data-raw-toggle
                    title={
                      rawOpen()
                        ? 'close the raw source view'
                        : 'view the raw body source + meta in a side panel'
                    }
                    onClick={() => setRawOpen((v) => !v)}
                  >
                    {rawOpen() ? '⟩ raw' : '⟨ raw'}
                  </button>
                </div>
                <Show when={actionError()}>
                  <p class="error">{actionError()}</p>
                </Show>

                {/* meta facts (TE-11: Portfolio entry-points carry rich
                    meta_extra — language, repo, branch, last_commit…) */}
                <Show when={metaRow().length > 0}>
                  <div class="dossier-meta-row">
                    <For each={metaRow()}>
                      {([k, v]) => (
                        <span class="dossier-meta-chip" data-meta-key={k}>
                          <span class="k">{k}</span> {v}
                        </span>
                      )}
                    </For>
                  </div>
                </Show>

                {/* subtree progress */}
                <Show when={progress().total > 0}>
                  <div class="dossier-progress">
                    <span>
                      {progress().done}/{progress().total} done in subtree
                    </span>
                    <div class="dossier-pbar">
                      <div style={{ width: `${pct()}%` }} />
                    </div>
                    <span>{pct()}%</span>
                  </div>
                </Show>

                {/* The other roots, one click away (TE-11): a compact strip
                    on the Workload home naming every other live tree. */}
                <Show when={isRoot() && otherRoots().length > 0}>
                  <div class="dossier-roots-strip">
                    <span class="dossier-roots-label">also in trak</span>
                    <For each={otherRoots()}>
                      {(r) => (
                        <button
                          type="button"
                          class="dossier-root-chip"
                          data-root-chip={r.id}
                          title={r.title}
                          onClick={() => {
                            void props.store.ensureRoot(r.id)
                            go(r.id)
                          }}
                        >
                          <span
                            class="dossier-dot"
                            style={{ background: statusHex(r.status) }}
                          />
                          <span class="dossier-root-chip-title">{codeOf(r.title)}</span>
                          <span class="dossier-root-chip-count">{rootCount(r)}</span>
                        </button>
                      )}
                    </For>
                  </div>
                </Show>

                {/* sticky section tabs */}
                <nav class="dossier-toc">
                  <button type="button" onClick={() => scrollToSection('dossier-sec-body')}>
                    Document
                  </button>
                  <Show when={ctx()}>
                    <button
                      type="button"
                      onClick={() => scrollToSection('dossier-sec-context')}
                    >
                      Context
                    </button>
                  </Show>
                  <button type="button" onClick={() => scrollToSection('dossier-sec-dag')}>
                    Execution DAG
                  </button>
                  <button type="button" onClick={() => scrollToSection('dossier-sec-subs')}>
                    Sub-issues
                  </button>
                  <button type="button" onClick={() => scrollToSection('dossier-sec-deps')}>
                    Dependencies
                  </button>
                  <Show when={hasSpawned()}>
                    <button
                      type="button"
                      onClick={() => scrollToSection('dossier-sec-spawned')}
                    >
                      Spawned <span class="dossier-toc-n">{spawned.items().length}</span>
                    </button>
                  </Show>
                  <button type="button" onClick={() => scrollToSection('dossier-sec-notes')}>
                    Notes
                  </button>
                </nav>

                {/* ── Body — the facet document (markdown + mermaid) ───── */}
                <section id="dossier-sec-body" class="dossier-section">
                  <div class="dossier-sec-head">
                    Document
                    <span class="hint">the facet body</span>
                  </div>
                  <Show when={f().body} fallback={<p class="dossier-empty">(no body)</p>}>
                    {(body) => <MarkdownBody source={body()} onNavigate={(fid) => go(fid)} />}
                  </Show>
                </section>

                {/* ── Context (TE-10): the parent's execution DAG with a
                       you-are-here marker on this facet. Roots skip it. ──── */}
                <Show when={ctx() && ctxLayout()}>
                  <section id="dossier-sec-context" class="dossier-section">
                    <div class="dossier-sec-head">
                      Context
                      <span class="hint">
                        this facet among its siblings — the parent's execution DAG
                      </span>
                      <Show when={depsLoading()}>
                        <span class="dossier-edges-loading">loading dependency edges…</span>
                      </Show>
                    </div>
                    <button
                      type="button"
                      class="dossier-ctx-parent"
                      data-ctx-parent={ctx()!.parent.id}
                      title={`open the parent dossier: ${ctx()!.parent.title}`}
                      onClick={() => go(ctx()!.parent.id)}
                    >
                      <span class="dossier-ctx-up">↖</span>
                      <span
                        class="dossier-dot"
                        style={{ background: statusHex(ctx()!.parent.status) }}
                      />
                      <span class="dossier-ctx-parent-title">{ctx()!.parent.title}</span>
                      <span class="dossier-ctx-parent-hint">open parent</span>
                    </button>
                    <div class="dossier-ctx-panel">
                      <ScopeDagSvg
                        layout={ctxLayout()!}
                        store={props.store}
                        svgClass="dossier-ctx-dag"
                        markerPrefix="dossier-ctx-arr"
                        nodeAttr="data-ctx-node"
                        hereId={docId()}
                        passes={passes}
                        depState={depState}
                        subCount={subCount}
                        onOpen={go}
                      />
                    </div>
                    <div class="dossier-ctx-legend">
                      <span class="dossier-here-key" /> you are here
                      <span class="dossier-legend-hint">
                        click a sibling to open its dossier · the title above ascends
                      </span>
                    </div>
                  </section>
                </Show>

                {/* ── Execution DAG ────────────────────────────────────── */}
                <section id="dossier-sec-dag" class="dossier-section">
                  <div class="dossier-sec-head">
                    Execution DAG
                    <span class="hint">
                      {dagDepth() === 'all'
                        ? 'the full subtree, to the leaves — hulls trace containment'
                        : 'direct children & their interdependencies'}
                    </span>
                    {/* TE-17: the cohort's links are fetching — the layout
                        re-ranks reactively the moment they land. */}
                    <Show when={depsLoading()}>
                      <span class="dossier-edges-loading">loading dependency edges…</span>
                    </Show>
                    {/* TE-12 depth control: Direct (default) | All */}
                    <div
                      class="dossier-depth-toggle"
                      role="group"
                      aria-label="Execution DAG depth"
                    >
                      <button
                        type="button"
                        data-depth="direct"
                        class={dagDepth() === 'direct' ? 'on' : ''}
                        aria-pressed={dagDepth() === 'direct'}
                        title="direct children only (the default)"
                        onClick={() => setDagDepth('direct')}
                      >
                        Direct
                      </button>
                      <button
                        type="button"
                        data-depth="all"
                        class={dagDepth() === 'all' ? 'on' : ''}
                        aria-pressed={dagDepth() === 'all'}
                        title="the full subtree, down to the leaves"
                        onClick={() => setDagDepth('all')}
                      >
                        All
                      </button>
                    </div>
                  </div>
                  <Show
                    when={!deepPending()}
                    fallback={
                      <p class="dossier-empty dossier-deep-loading">
                        loading the full subtree…
                      </p>
                    }
                  >
                  <Show
                    when={activeDagLayout()}
                    fallback={
                      <p class="dossier-empty">Leaf node — no sub-issues to lay out.</p>
                    }
                  >
                    {(lay) => (
                      <>
                        <div class="dossier-dag-panel">
                          <ScopeDagSvg
                            layout={lay()}
                            store={props.store}
                            svgClass="dossier-dag"
                            markerPrefix="dossier-arr"
                            nodeAttr="data-dag-node"
                            passes={passes}
                            depState={depState}
                            subCount={subCount}
                            onOpen={go}
                          />
                        </div>
                        <div class="dossier-dag-legend">
                          <span>
                            <svg width="26" height="8">
                              <line x1="0" y1="4" x2="26" y2="4" stroke="#8a93a6" stroke-width="1.6" />
                            </svg>{' '}
                            depends_on
                          </span>
                          <span>
                            <svg width="26" height="8">
                              <line x1="0" y1="4" x2="26" y2="4" stroke="#e08585" stroke-width="1.6" />
                            </svg>{' '}
                            blocks
                          </span>
                          <span>
                            <svg width="26" height="8">
                              <line
                                x1="0"
                                y1="4"
                                x2="26"
                                y2="4"
                                stroke="#5b6475"
                                stroke-width="1.6"
                                stroke-dasharray="5,4"
                              />
                            </svg>{' '}
                            relates_to
                          </span>
                          <span>
                            <svg width="26" height="8">
                              <line
                                x1="0"
                                y1="4"
                                x2="26"
                                y2="4"
                                stroke="#c39ad6"
                                stroke-width="1.6"
                                stroke-dasharray="2,4"
                              />
                            </svg>{' '}
                            duplicates
                          </span>
                          <Show when={dagDepth() === 'all'}>
                            <span>
                              <span class="dossier-hull-key" /> containment hull — its
                              title opens that scope
                            </span>
                          </Show>
                          <span class="dossier-legend-hint">
                            hover a node to trace its edges · click to open
                          </span>
                        </div>
                      </>
                    )}
                  </Show>
                  </Show>
                </section>

                {/* ── Sub-issues (TE-6 resolution order) ───────────────── */}
                <section id="dossier-sec-subs" class="dossier-section">
                  <div class="dossier-sec-head">
                    Sub-issues
                    <span class="hint">
                      {visKids().length} of {kids().length} shown · dependency order
                    </span>
                  </div>
                  <Show
                    when={kids().length > 0}
                    fallback={<p class="dossier-empty">No sub-issues.</p>}
                  >
                    <div class="dossier-sub-list">
                      <For each={visKids()}>
                        {(k) => {
                          const kp = () => {
                            const idx = props.store.index()
                            return idx ? subtreeProgress(idx, k.id) : { done: 0, total: 0 }
                          }
                          return (
                            <button
                              type="button"
                              class={`dossier-sub-row ${isUrgent(k.meta) ? 'urgent' : ''}`}
                              data-sub-id={k.id}
                              onClick={() => go(k.id)}
                            >
                              <span
                                class="dossier-dot"
                                style={{ background: statusHex(k.status) }}
                                title={k.status}
                              />
                              <Show when={depState(k)}>
                                {(dep) => (
                                  <span
                                    class={`dossier-dep-marker ${dep()}`}
                                    title={
                                      dep() === 'blocked'
                                        ? 'blocked — waiting on open dependencies'
                                        : 'ready — dependencies resolved'
                                    }
                                  >
                                    {dep() === 'blocked' ? '⊘' : '▸'}
                                  </span>
                                )}
                              </Show>
                              <span class="dossier-sub-title">{k.title}</span>
                              <span class="dossier-sub-sid">{shortId(k.id)}</span>
                              <Show when={subCount(k.id) > 0}>
                                <span class="dossier-sub-kbadge">{subCount(k.id)} sub</span>
                              </Show>
                              <span class="dossier-sub-prog">
                                {kp().total > 0 ? `${kp().done}/${kp().total}` : '—'}
                              </span>
                              <span class="dossier-sub-stat">{k.status}</span>
                            </button>
                          )
                        }}
                      </For>
                      <Show when={kids().length - visKids().length > 0}>
                        <div class="dossier-hidden-note">
                          {kids().length - visKids().length} sub-issue
                          {kids().length - visKids().length > 1 ? 's' : ''} hidden by status
                          filter
                        </div>
                      </Show>
                    </div>
                  </Show>
                </section>

                {/* ── Dependencies prose ───────────────────────────────── */}
                <section id="dossier-sec-deps" class="dossier-section">
                  <div class="dossier-sec-head">
                    Dependencies
                    <span class="hint">this node's own edges</span>
                  </div>
                  <Show
                    when={deps() && hasAnyDeps(deps()!)}
                    fallback={
                      <p class="dossier-empty">No dependency edges on this node.</p>
                    }
                  >
                    <div class="dossier-dep-block">
                      <DepRefs verb="Blocked by" refs={deps()!.blockedBy} />
                      <DepRefs verb="Depends on" refs={deps()!.dependsOn} />
                      <DepRefs verb="Blocks" refs={deps()!.blocks} />
                      <DepRefs verb="Needed by" refs={deps()!.neededBy} />
                      <DepRefs verb="Relates to" refs={deps()!.relates} />
                      <DepRefs verb="Duplicates" refs={deps()!.duplicates} />
                    </div>
                  </Show>
                </section>

                {/* ── Spawned (CONV-GATHER) — provenance-gathered artifacts ── */}
                <Show when={hasSpawned()}>
                  <section id="dossier-sec-spawned" class="dossier-section">
                    <div class="dossier-sec-head">
                      Spawned
                      <span class="hint">
                        {spawned.items().length} facet
                        {spawned.items().length === 1 ? '' : 's'} this conversation
                        spawned (by provenance · meta.conversation)
                        {spawnedView() === 'dag'
                          ? ' · their inter-dependencies as a DAG'
                          : ' · grouped by home'}
                      </span>
                      <Show when={spawned.loading() || spawned.edgesLoading()}>
                        <span class="dossier-edges-loading">
                          {spawned.loading() ? 'gathering…' : 'wiring edges…'}
                        </span>
                      </Show>
                      {/* DAG | List toggle — the DAG is the default; the flat
                          grouped list stays one click away. */}
                      <div
                        class="dossier-depth-toggle"
                        role="group"
                        aria-label="Spawned view"
                      >
                        <button
                          type="button"
                          data-spawned-view="dag"
                          class={spawnedView() === 'dag' ? 'on' : ''}
                          aria-pressed={spawnedView() === 'dag'}
                          title="the provenance set as a DAG (the default)"
                          onClick={() => setSpawnedView('dag')}
                        >
                          DAG
                        </button>
                        <button
                          type="button"
                          data-spawned-view="list"
                          class={spawnedView() === 'list' ? 'on' : ''}
                          aria-pressed={spawnedView() === 'list'}
                          title="the flat list, grouped by home"
                          onClick={() => setSpawnedView('list')}
                        >
                          List
                        </button>
                      </div>
                    </div>
                    <Show when={spawned.loadError()}>
                      <p class="error">{spawned.loadError()}</p>
                    </Show>
                    {/* ── DAG view: same renderer/lens as the Execution DAG ── */}
                    <Show when={spawnedView() === 'dag'}>
                      <Show
                        when={spawnedLayout()}
                        fallback={<p class="dossier-empty">gathering the provenance DAG…</p>}
                      >
                        {(lay) => (
                          <div class="dossier-dag-panel dossier-spawned-dag-panel">
                            <ScopeDagSvg
                              layout={lay()}
                              store={props.store}
                              nodeOf={spawnedNodeOf}
                              svgClass="dossier-dag dossier-spawned-dag"
                              markerPrefix="dossier-spawned-arr"
                              nodeAttr="data-dag-node"
                              passes={passes}
                              depState={depState}
                              subCount={subCount}
                              onOpen={go}
                            />
                          </div>
                        )}
                      </Show>
                    </Show>
                    {/* ── List fallback: the flat grouped list ─────────────── */}
                    <Show when={spawnedView() === 'list'}>
                    <div class="dossier-spawned-groups">
                      <For each={spawned.groups()}>
                        {(g) => (
                          <div class="dossier-spawned-group" data-home-id={g.homeId ?? ''}>
                            <div class="dossier-spawned-home">
                              <Show
                                when={g.homeId}
                                fallback={<span class="dossier-spawned-home-name">forest root</span>}
                              >
                                {(homeId) => (
                                  <button
                                    type="button"
                                    class="dossier-spawned-home-link"
                                    title={g.homeTitle ?? homeId()}
                                    onClick={() => go(homeId())}
                                  >
                                    <span class="dossier-spawned-home-arrow">↖</span>
                                    <span class="dossier-spawned-home-name">
                                      {g.homeTitle ? codeOf(g.homeTitle) : shortId(homeId())}
                                    </span>
                                  </button>
                                )}
                              </Show>
                              <span class="dossier-spawned-home-n">{g.items.length}</span>
                            </div>
                            <div class="dossier-spawned-list">
                              <For each={g.items}>
                                {(it) => (
                                  <button
                                    type="button"
                                    class="dossier-spawned-row"
                                    data-spawned-id={it.id}
                                    title={it.title}
                                    onClick={() => go(it.id)}
                                  >
                                    <span
                                      class="dossier-dot"
                                      style={{ background: statusHex(it.status) }}
                                      title={it.status}
                                    />
                                    <span class="dossier-spawned-title">{it.title}</span>
                                    <span class="dossier-spawned-sid">{shortId(it.id)}</span>
                                    <span class="dossier-spawned-stat">{it.status}</span>
                                  </button>
                                )}
                              </For>
                            </div>
                          </div>
                        )}
                      </For>
                    </div>
                    </Show>
                  </section>
                </Show>

                {/* ── Notes (discuss thread, below the body sections) ──── */}
                <section id="dossier-sec-notes" class="dossier-section">
                  <NotesThread store={props.store} conn={props.conn} facetId={docId} />
                </section>

                {/* ── Archive ──────────────────────────────────────────── */}
                <Show when={!isRootDoc()}>
                  <section class="dossier-section dag-archive">
                    <Show
                      when={f().status.toLowerCase() !== 'archived'}
                      fallback={<p class="meta">this facet is archived</p>}
                    >
                      <Show
                        when={confirmingArchive()}
                        fallback={
                          <button
                            type="button"
                            class="dag-archive-btn"
                            onClick={() => setConfirmingArchive(true)}
                          >
                            archive…
                          </button>
                        }
                      >
                        <span class="meta">archive this facet (and hide its subtree)?</span>
                        <button
                          type="button"
                          class="dag-archive-btn confirm"
                          onClick={() => void doArchive()}
                        >
                          confirm archive
                        </button>
                        <button type="button" onClick={() => setConfirmingArchive(false)}>
                          cancel
                        </button>
                      </Show>
                    </Show>
                  </section>
                </Show>
              </article>
            )}
          </Show>
        </Show>
      </main>

      {/* ── TE-24 raw lens — additive side drawer (body source + meta) ──── */}
      <Show when={rawOpen() && facet()}>
        {(f) => <RawFacetDrawer facet={f()} onClose={() => setRawOpen(false)} />}
      </Show>
    </div>
  )
}
