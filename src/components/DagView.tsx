// The Workload execution DAG — the app's single view.
//
// Layout: one flat, global dagre graph (core/layout.ts) — the traditional
// mermaid TD look. Expanding a facet DISSOLVES its boundary: its children
// join the graph as ordinary cards tied to the parent by subtle containment
// edges, and every depends_on edge between visible nodes is a first-class
// dagre edge the engine ranks and routes itself. Collapsing (the ▾ chip)
// folds the subtree back into the parent card.
//
// Card sizes are DOM-measured (a shared ResizeObserver feeds a sizes map;
// expand/collapse re-measures synchronously inside the FLIP mutation so the
// final geometry is known before the animation inverts). Expansion reflows
// with FLIP transitions (core/flip.ts).
//
// Edges render as rounded polylines in an SVG overlay positioned from
// layout coordinates — no per-frame DOM measuring. dagre routes are
// validated against card rects; any route that would slice a card falls
// back to the Manhattan router (core/route.ts). During a FLIP settle the
// overlay briefly dims (nodes glide into routes that are already final).

import {
  createContext,
  createMemo,
  createSignal,
  onMount,
  onCleanup,
  useContext,
  For,
  Show,
  untrack,
  type Accessor,
  type JSX,
} from 'solid-js'
import type { WorkloadStore } from '@core/workload-store'
import {
  renderableChildren,
  statusClass,
  isMachineRequested,
  neighborhood,
  incidentEdgeKeys,
  type DagNode,
  type VisibleEdge,
} from '@core/dag'
import { EMPTY_LAYOUT, type DagLayout, type Rect, type Size } from '@core/layout'
import { LAYOUT_MODES, DEFAULT_LAYOUT_MODE, layoutMode } from '@core/layouts'
import { resetStableLayout } from '@core/stable-layout'
import { routeCross, roundedPath, polylineHitsRect, bezierRoute } from '@core/route'
import { withFlip, FLIP_DURATION_MS } from '@core/flip'

interface DagCtx {
  store: WorkloadStore
  /** Expand/collapse with FLIP reflow animation. */
  toggle: (id: string) => void
  /** Hover neighborhood (null = nothing hovered). Members get an additive
   *  halo; everything else keeps full opacity — hover never dims. */
  hot: Accessor<Set<string> | null>
  hotEdges: Accessor<Set<string> | null>
  /** The computed global layout for everything visible. */
  layout: Accessor<DagLayout>
  /** Card-size measurement registry (key `card:<id>`). */
  registerMeasure: (key: string, el: HTMLElement) => void
  unregisterMeasure: (key: string) => void
}

const DagContext = createContext<DagCtx>()

function useDag(): DagCtx {
  const ctx = useContext(DagContext)
  if (!ctx) throw new Error('DagContext missing')
  return ctx
}

const px = (v: number): string => `${Math.round(v * 100) / 100}px`

// ─── Node card ──────────────────────────────────────────────────────────────

function NodeCard(props: { id: string }) {
  const { store, toggle, hot, layout, registerMeasure, unregisterMeasure } = useDag()
  const n = (): DagNode | undefined => store.node(props.id)
  const kidCount = (): number => {
    const idx = store.index()
    return idx ? renderableChildren(idx, props.id, store.showArchived()).length : 0
  }
  const isOpen = (): boolean => store.openSet().has(props.id) && kidCount() > 0
  const notes = (): number => store.noteCounts().get(props.id) ?? 0
  const machine = (): boolean => {
    const f = n()
    return f ? isMachineRequested(f.meta) : false
  }
  /** Additive hover highlight: in the hovered neighborhood -> halo.
   *  Everything outside stays at full opacity (no dimming, ever). */
  const halo = (): boolean => {
    const h = hot()
    return h !== null && h.has(props.id)
  }

  const classes = (): string => {
    const f = n()
    const parts = ['dag-node', 'placed', f ? statusClass(f.status) : 'st-other']
    if (filled()) parts.push('fill')
    if (isOpen()) parts.push('open')
    if (store.selected() === props.id) parts.push('selected')
    if (f && f.status.toLowerCase() === 'archived') parts.push('archived')
    if (halo()) parts.push('halo')
    return parts.join(' ')
  }

  const style = (): JSX.CSSProperties | undefined => {
    const p = layout().nodes.get(props.id)
    if (!p) return undefined
    if (p.fill) {
      return {
        left: px(p.rel.x),
        top: px(p.rel.y),
        width: px(p.rel.w),
        height: px(p.rel.h),
      }
    }
    return { left: px(p.rel.x), top: px(p.rel.y) }
  }
  const filled = (): boolean => layout().nodes.get(props.id)?.fill === true

  const measureKey = `card:${props.id}`
  onCleanup(() => {
    unregisterMeasure(measureKey)
    // A hovered card that unmounts (collapse) never fires mouseleave —
    // clear the hover so the halos don't stick.
    if (untrack(() => store.hoverNode()) === props.id) store.setHoverNode(null)
  })

  return (
    <div
      ref={(el) => registerMeasure(measureKey, el)}
      class={classes()}
      style={style()}
      data-flip-id={`node:${props.id}`}
      data-node-anchor={props.id}
      data-node-id={props.id}
      onClick={() => store.setSelected(props.id)}
      onMouseEnter={() => store.setHoverNode(props.id)}
      onMouseLeave={() => store.setHoverNode(null)}
    >
      <span class="dag-dot" title={n()?.status ?? ''} />
      <span class="dag-title">{n()?.title ?? props.id}</span>
      <button
        type="button"
        class={`dag-machine ${machine() ? 'on' : ''}`}
        title={
          machine()
            ? 'requested for machine implementation — click to withdraw'
            : 'request machine implementation'
        }
        onClick={(e) => {
          e.stopPropagation()
          // Self-retrying attempt: an auth bounce parks the toggle on the
          // session queue (banner + replay after re-login) instead of dying
          // as an unhandled rejection.
          const want = !machine()
          const attempt = async (): Promise<void> => {
            try {
              await store.setMachineRequest(props.id, want)
            } catch (err) {
              if (store.session.intercept(err, attempt)) return
              console.error('[dag] machine-request toggle failed:', err)
            }
          }
          void attempt()
        }}
      >
        ⚙
      </button>
      <Show when={notes() > 0}>
        <span class="dag-notes" title={`${notes()} note${notes() === 1 ? '' : 's'}`}>
          🗨 {notes()}
        </span>
      </Show>
      <Show when={kidCount() > 0}>
        <button
          type="button"
          class={`dag-kids ${isOpen() ? 'open' : ''}`}
          title={
            isOpen()
              ? `collapse ${kidCount()} children back into this node`
              : `expand ${kidCount()} children into the graph`
          }
          onClick={(e) => {
            e.stopPropagation()
            toggle(props.id)
          }}
        >
          {isOpen() ? '▾' : '▸'} {kidCount()}
        </button>
      </Show>
    </div>
  )
}

// ─── Zone layer (swimlanes / wave bands / epic columns) ─────────────────────

function ZoneLayer() {
  const { layout } = useDag()
  return (
    <For each={layout().zones ?? []}>
      {(z) => (
        <div
          class="dag-zone"
          style={{
            left: px(z.rect.x),
            top: px(z.rect.y),
            width: px(z.rect.w),
            height: px(z.rect.h),
          }}
        >
          <Show when={z.label}>
            <span class="dag-zone-label">{z.label}</span>
          </Show>
        </div>
      )}
    </For>
  )
}

// ─── Edge overlay ───────────────────────────────────────────────────────────

interface EdgePath {
  key: string
  d: string
  kind: 'blocking' | 'satisfied' | 'containment'
  /** Dep edges participate in hover highlighting and click-to-hide;
   *  containment edges are decoration. */
  dep: boolean
}

function EdgeLayer(props: { settling: Accessor<boolean> }) {
  const { store, hotEdges, layout } = useDag()

  // Every visible card is an obstacle for routing/validation.
  const world = createMemo(() => {
    const lay = layout()
    const cards: { id: string; rect: Rect }[] = []
    for (const [id, p] of lay.nodes) cards.push({ id, rect: p.abs })
    return cards
  })

  /** Strict mode: dagre route if clean, else the Manhattan router.
   *  Overlay mode (tiled/experimental layouts): the provided route as-is,
   *  else a plain facing-sides bezier. */
  const routeFor = (
    key: string,
    fromId: string,
    toId: string,
  ): string | null => {
    const lay = layout()
    const s = lay.nodes.get(fromId)?.abs
    const t = lay.nodes.get(toId)?.abs
    if (!s || !t) return null
    const given = lay.routes.get(key)
    if (lay.edgeMode === 'overlay') {
      return given ? roundedPath(given, 10) : bezierRoute(s, t)
    }
    const obstacles = world()
      .filter((c) => c.id !== fromId && c.id !== toId)
      .map((c) => c.rect)
    if (given && !polylineHitsRect(given, obstacles)) {
      return roundedPath(given)
    }
    return roundedPath(routeCross(s, t, obstacles))
  }

  const paths = createMemo<EdgePath[]>(() => {
    const lay = layout()
    const out: EdgePath[] = []

    // Containment edges first (they render underneath the dep edges). A
    // containment pair that ALSO has a dep edge defers to it.
    const depPairs = new Set<string>()
    for (const e of store.shownEdges()) {
      depPairs.add(`${e.upstreamId}|${e.downstreamId}`)
      depPairs.add(`${e.downstreamId}|${e.upstreamId}`)
    }
    for (const { p, c } of lay.containment) {
      if (depPairs.has(`${p}|${c}`)) continue
      // Containment is decoration: render the provided route when it's
      // clean (strict) or as-is (overlay); never Manhattan-reroute it.
      const route = lay.routes.get(`contain:${p}->${c}`)
      if (!route) continue
      if (lay.edgeMode !== 'overlay') {
        const obstacles = world()
          .filter((w) => w.id !== p && w.id !== c)
          .map((w) => w.rect)
        if (polylineHitsRect(route, obstacles)) continue
      }
      out.push({ key: `contain:${p}->${c}`, d: roundedPath(route, 10), kind: 'containment', dep: false })
    }

    for (const e of store.shownEdges()) {
      const d = routeFor(e.key, e.upstreamId, e.downstreamId)
      if (d) {
        out.push({ key: e.key, d, kind: e.blocking ? 'blocking' : 'satisfied', dep: true })
      }
    }
    return out
  })

  // Additive highlight only: hovered edges brighten/thicken, everything
  // else keeps its resting style (no cold/dim state).
  const edgeClass = (p: EdgePath): string => {
    const parts = ['dag-edge', p.kind]
    const h = hotEdges()
    if (h !== null && p.dep && h.has(p.key)) parts.push('hot')
    return parts.join(' ')
  }

  const markerFor = (p: EdgePath): string =>
    p.kind === 'blocking'
      ? 'url(#dag-arrow-blocking)'
      : p.kind === 'satisfied'
        ? 'url(#dag-arrow-ok)'
        : 'url(#dag-arrow-contain)'

  return (
    <svg class={`dag-edges ${props.settling() ? 'settling' : ''}`} aria-hidden="true">
      <defs>
        <marker id="dag-arrow-blocking" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
          <path d="M 0 0 L 10 5 L 0 10 z" fill="#e3645b" />
        </marker>
        <marker id="dag-arrow-ok" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
          <path d="M 0 0 L 10 5 L 0 10 z" fill="#4d8a57" />
        </marker>
        <marker id="dag-arrow-contain" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 0 L 10 5 L 0 10 z" fill="#484f58" />
        </marker>
      </defs>
      <For each={paths()}>
        {(p) => (
          <g class={edgeClass(p)} data-edge-key={p.key}>
            <Show when={p.dep}>
              <path class="dag-edge-hit" d={p.d}
                onMouseEnter={() => store.setHoverEdge(p.key)}
                onMouseLeave={() => store.setHoverEdge(null)}
                onClick={(e) => {
                  e.stopPropagation()
                  // The element unmounts on hide — mouseleave never fires.
                  store.setHoverEdge(null)
                  store.hideEdge(p.key)
                }}
              >
                <title>click to hide this dependency edge</title>
              </path>
            </Show>
            <path class="dag-edge-line" d={p.d} marker-end={markerFor(p)} />
          </g>
        )}
      </For>
    </svg>
  )
}

// ─── The view ───────────────────────────────────────────────────────────────

export function DagView(props: { store: WorkloadStore }) {
  let canvasEl: HTMLDivElement | undefined

  // ── Card-size measurement ─────────────────────────────────────────────────
  // One registry + one ResizeObserver; sizes feed the layout memo. offsetWidth/
  // offsetHeight are transform-free, so in-flight FLIP transforms don't pollute.
  const [sizes, setSizes] = createSignal<Map<string, Size>>(new Map())
  const registry = new Map<string, HTMLElement>()
  let ro: ResizeObserver | undefined

  const readSizes = (): void => {
    const cur = untrack(sizes)
    let next: Map<string, Size> | null = null
    for (const [key, el] of registry) {
      if (!el.isConnected) continue
      if (el.classList.contains('fill')) continue // tile-sized, not natural
      const w = el.offsetWidth
      const h = el.offsetHeight
      if (w === 0 && h === 0) continue
      const prev = cur.get(key)
      if (prev && Math.abs(prev.w - w) < 1 && Math.abs(prev.h - h) < 1) continue
      next ??= new Map(cur)
      next.set(key, { w, h })
    }
    if (next) setSizes(next)
  }

  const registerMeasure = (key: string, el: HTMLElement): void => {
    registry.set(key, el)
    ro?.observe(el)
  }
  const unregisterMeasure = (key: string): void => {
    const el = registry.get(key)
    if (el) ro?.unobserve(el)
    registry.delete(key)
    // Keep the last known size — it's a better estimate than title length
    // if the node re-renders (collapse → re-expand).
  }

  onMount(() => {
    ro = new ResizeObserver(() => readSizes())
    for (const el of registry.values()) ro.observe(el)
    onCleanup(() => ro?.disconnect())
  })

  // ── Viewport budget — the pack wraps inside it, nodes stay on screen ────
  const [viewportW, setViewportW] = createSignal(
    typeof window !== 'undefined' ? Math.max(320, window.innerWidth) : Infinity,
  )
  const [viewportH, setViewportH] = createSignal(
    typeof window !== 'undefined' ? Math.max(320, window.innerHeight) : 800,
  )
  const measureViewport = (el: HTMLElement): void => {
    // The scroll container's client size minus the canvas padding (24px×2).
    setViewportW(Math.max(320, el.clientWidth - 48))
    setViewportH(Math.max(320, el.clientHeight - 48))
  }
  const scrollRef = (el: HTMLDivElement): void => {
    measureViewport(el)
    const vro = new ResizeObserver(() => measureViewport(el))
    vro.observe(el)
    onCleanup(() => vro.disconnect())
  }

  // ── Layout (recomputes when the visible set, edges, sizes, or viewport
  //    change) ───────────────────────────────────────────────────────────────
  // ── Layout mode (DAG-LAB switcher; persisted) ─────────────────────────────
  const [mode, setMode] = createSignal(
    (typeof localStorage !== 'undefined' && localStorage.getItem('trak-ui.layout')) ||
      DEFAULT_LAYOUT_MODE,
  )

  // Bumped by the explicit re-layout button: the only path to a global
  // reshuffle in stable mode (expand/collapse stay local).
  const [layoutEpoch, setLayoutEpoch] = createSignal(0)

  const layout = createMemo<DagLayout>(() => {
    layoutEpoch()
    const idx = props.store.index()
    if (!idx) return EMPTY_LAYOUT
    const t0 = performance.now()
    const result = layoutMode(mode()).compute({
      index: idx,
      open: props.store.openSet(),
      showArchived: props.store.showArchived(),
      edges: props.store.edges(),
      sizes: sizes(),
      viewportW: viewportW(),
      viewportH: viewportH(),
    })
    if (typeof window !== 'undefined') {
      ;(window as unknown as { __dagLayoutMs?: number }).__dagLayoutMs =
        performance.now() - t0
    }
    return result
  })

  // Playwright hooks (read-only) — mirror window.__trakStore.
  if (typeof window !== 'undefined') {
    const w = window as unknown as {
      __dagLayout?: unknown
      __dagLayoutMode?: unknown
      __dagSetLayout?: unknown
    }
    w.__dagLayout = layout
    w.__dagLayoutMode = mode
    w.__dagSetLayout = (id: string) => switchLayout(id)
  }

  // ── Expand/collapse with FLIP ─────────────────────────────────────────────
  const [settling, setSettling] = createSignal(false)
  let settleTimer: ReturnType<typeof setTimeout> | undefined

  const reflow = (mutate: () => void): void => {
    // The reflow moves cards out from under the cursor and recreates edge
    // elements — pending hover state would stick (mouseleave never fires).
    props.store.setHoverNode(null)
    props.store.setHoverEdge(null)
    withFlip(canvasEl, () => {
      mutate()
      // New cards exist in the DOM now; measure them synchronously so the
      // layout that FLIP inverts against is final.
      readSizes()
    })
    setSettling(true)
    clearTimeout(settleTimer)
    settleTimer = setTimeout(() => setSettling(false), FLIP_DURATION_MS + 60)
    // Settle re-measure: catch anything (fonts, wrapped chips) that resized
    // after the burst window.
    setTimeout(() => readSizes(), FLIP_DURATION_MS + 80)
  }
  onCleanup(() => clearTimeout(settleTimer))

  const toggle = (id: string): void => reflow(() => props.store.toggleOpen(id))

  const switchLayout = (id: string): void => {
    if (id === untrack(mode)) return
    reflow(() => setMode(id))
    if (typeof localStorage !== 'undefined') localStorage.setItem('trak-ui.layout', id)
  }

  const collapseAll = (): void =>
    reflow(() => {
      for (const id of [...props.store.open()]) props.store.collapse(id)
    })

  // User-invoked global tidy: forget the stable skeleton and recompute
  // from scratch (FLIP carries every card to its fresh home).
  const relayout = (): void =>
    reflow(() => {
      resetStableLayout()
      setLayoutEpoch((e) => e + 1)
    })

  const revealCard = (id: string): void => {
    props.store.setSelected(id)
    canvasEl
      ?.querySelector(`[data-node-id="${id}"]`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' })
  }

  const hot = createMemo<Set<string> | null>(() => {
    const hn = props.store.hoverNode()
    if (hn) return neighborhood(props.store.shownEdges(), hn)
    const he = props.store.hoverEdge()
    if (he) {
      const e = props.store.shownEdges().find((x: VisibleEdge) => x.key === he)
      return e ? new Set([e.upstreamId, e.downstreamId]) : null
    }
    return null
  })

  const hotEdges = createMemo<Set<string> | null>(() => {
    const hn = props.store.hoverNode()
    if (hn) return incidentEdgeKeys(props.store.shownEdges(), hn)
    const he = props.store.hoverEdge()
    if (he) return new Set([he])
    return null
  })

  const ctx: DagCtx = {
    store: props.store,
    toggle,
    hot,
    hotEdges,
    layout,
    registerMeasure,
    unregisterMeasure,
  }

  // Flat render list: every visible node is a card in the global graph.
  // Sorted for a stable DOM order (positions come from the layout anyway).
  const flat = createMemo<string[]>(() => [...props.store.visible()].sort())

  return (
    <DagContext.Provider value={ctx}>
      <Show
        when={props.store.rootState() === 'ready'}
        fallback={
          <div class="dag-status">
            <Show when={props.store.rootState() === 'discovering'}>
              <p>discovering the Workload root…</p>
            </Show>
            <Show when={props.store.rootState() === 'missing'}>
              <p>
                No <strong>Workload</strong> root facet found (looking for a root facet
                titled “Workload” tagged <code>workload</code>+<code>root</code>).
                Retrying…
              </p>
              <button type="button" onClick={() => void props.store.refresh()}>
                retry now
              </button>
            </Show>
            <Show when={props.store.rootState() === 'error'}>
              <p class="error">{props.store.loadError()}</p>
              <button type="button" onClick={() => void props.store.refresh()}>
                retry
              </button>
            </Show>
          </div>
        }
      >
        <div class="dag-stage">
          <div class="dag-layout-switch" title={layoutMode(mode()).blurb}>
            <span class="dag-layout-label">layout</span>
            <select
              value={mode()}
              onChange={(e) => switchLayout(e.currentTarget.value)}
            >
              <For each={LAYOUT_MODES}>
                {(m) => (
                  <option value={m.id} title={m.blurb}>
                    {m.name}
                  </option>
                )}
              </For>
            </select>
            <button
              type="button"
              class="dag-relayout"
              title="re-run the global layout (stable mode never reshuffles on its own)"
              onClick={relayout}
            >
              ⟲ re-layout
            </button>
          </div>
          <Show when={props.store.open().length > 0}>
            <div class="dag-open-strip">
            <span class="dag-open-label">open</span>
            <For each={props.store.open()}>
              {(id) => (
                <span class="dag-open-chip">
                  <button
                    type="button"
                    class="dag-open-name"
                    title="scroll to this node"
                    onClick={() => revealCard(id)}
                  >
                    {(props.store.node(id)?.title ?? id).slice(0, 28)}
                  </button>
                  <button
                    type="button"
                    class="dag-open-close"
                    title="collapse"
                    aria-label={`collapse ${props.store.node(id)?.title ?? id}`}
                    onClick={() => toggle(id)}
                  >
                    ×
                  </button>
                </span>
              )}
            </For>
              <Show when={props.store.open().length > 1}>
                <button type="button" class="dag-open-collapse-all" onClick={collapseAll}>
                  collapse all
                </button>
              </Show>
            </div>
          </Show>
          <div class="dag-scroll" ref={scrollRef}>
            <div class="dag-canvas" ref={canvasEl}>
              <div
                class="dag-root-row"
                style={{ width: px(layout().rootSize.w), height: px(layout().rootSize.h) }}
              >
                <ZoneLayer />
                <EdgeLayer settling={settling} />
                <For each={flat()}>{(id) => <NodeCard id={id} />}</For>
              </div>
            </div>
          </div>
        </div>
      </Show>
    </DagContext.Provider>
  )
}
