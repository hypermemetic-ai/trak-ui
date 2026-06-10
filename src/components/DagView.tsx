// The Workload execution DAG — the app's single view.
//
// Layout: layered, mermaid-style. Every container (the root canvas and each
// expanded box) lays out its direct children with dagre (core/layout.ts,
// rankdir TB); children without dep edges FLOAT — a skyline packer drops
// them into the lowest free pocket around boxes and ranked graphs. Children are absolutely positioned from the layout result; a
// collapsed facet is a card, an expanded facet becomes a bounded box whose
// header is the facet's own card — recursively, to any depth.
//
// Card sizes are DOM-measured (a shared ResizeObserver feeds a sizes map;
// expand/collapse re-measures synchronously inside the FLIP mutation so the
// final geometry is known before the animation inverts). Expansion reflows
// with FLIP transitions (core/flip.ts).
//
// Edges: intra-container routes come from dagre's points; cross-container
// edges are Manhattan-routed around node cards (core/route.ts). Both render
// as rounded polylines in an SVG overlay positioned from layout coordinates
// — no per-frame DOM measuring. During a FLIP settle the overlay briefly
// dims (nodes glide into routes that are already final).

import {
  createContext,
  createMemo,
  createSignal,
  createEffect,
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
import {
  computeLayout,
  EMPTY_LAYOUT,
  type DagLayout,
  type PlacedNode,
  type Rect,
  type Size,
} from '@core/layout'
import { routeCross, roundedPath, rectContains, polylineHitsRect } from '@core/route'
import { withFlip, FLIP_DURATION_MS } from '@core/flip'

interface DagCtx {
  store: WorkloadStore
  /** Expand/collapse with FLIP reflow animation. */
  toggle: (id: string) => void
  /** Hover neighborhood (null = nothing hovered, nobody dims). */
  hot: Accessor<Set<string> | null>
  hotEdges: Accessor<Set<string> | null>
  /** The computed dagre/grid layout for everything visible. */
  layout: Accessor<DagLayout>
  /** Card-size measurement registry (keys `card:<id>` / `hdr:<id>`). */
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

function NodeCard(props: { id: string; inHeader?: boolean; place?: Accessor<PlacedNode | undefined> }) {
  const { store, toggle, hot, registerMeasure, unregisterMeasure } = useDag()
  const n = (): DagNode | undefined => store.node(props.id)
  const kidCount = (): number => {
    const idx = store.index()
    return idx ? renderableChildren(idx, props.id, store.showArchived()).length : 0
  }
  const notes = (): number => store.noteCounts().get(props.id) ?? 0
  const machine = (): boolean => {
    const f = n()
    return f ? isMachineRequested(f.meta) : false
  }
  const dimmed = (): boolean => {
    const h = hot()
    return h !== null && !h.has(props.id)
  }

  const classes = (): string => {
    const f = n()
    const parts = ['dag-node', f ? statusClass(f.status) : 'st-other']
    if (props.inHeader) parts.push('in-header')
    else parts.push('placed')
    if (store.selected() === props.id) parts.push('selected')
    if (f && f.status.toLowerCase() === 'archived') parts.push('archived')
    if (dimmed()) parts.push('dim')
    return parts.join(' ')
  }

  const style = (): JSX.CSSProperties | undefined => {
    const p = props.place?.()
    return p ? { left: px(p.rel.x), top: px(p.rel.y) } : undefined
  }

  const measureKey = props.inHeader ? `hdr:${props.id}` : `card:${props.id}`
  onCleanup(() => {
    unregisterMeasure(measureKey)
    // A hovered card that unmounts (collapse/expand swap) never fires
    // mouseleave — clear the hover so the canvas doesn't stay dimmed.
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
          void store.setMachineRequest(props.id, !machine())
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
        <Show
          when={!props.inHeader}
          fallback={<span class="dag-kids static">{kidCount()}</span>}
        >
          <button
            type="button"
            class="dag-kids"
            title={`expand ${kidCount()} children`}
            onClick={(e) => {
              e.stopPropagation()
              toggle(props.id)
            }}
          >
            ▸ {kidCount()}
          </button>
        </Show>
      </Show>
    </div>
  )
}

// ─── Recursive node/box ─────────────────────────────────────────────────────

function NodeBox(props: { id: string }) {
  const { store, toggle, layout } = useDag()
  const children = createMemo<DagNode[]>(() => {
    const idx = store.index()
    return idx ? renderableChildren(idx, props.id, store.showArchived()) : []
  })
  const expanded = (): boolean => store.openSet().has(props.id) && children().length > 0
  const place = (): PlacedNode | undefined => layout().nodes.get(props.id)

  const boxStyle = (): JSX.CSSProperties => {
    const p = place()
    if (!p) return {}
    return { left: px(p.rel.x), top: px(p.rel.y), width: px(p.rel.w), height: px(p.rel.h) }
  }

  return (
    <Show when={expanded()} fallback={<NodeCard id={props.id} place={place} />}>
      <section
        class="dag-box"
        style={boxStyle()}
        data-flip-id={`box:${props.id}`}
        data-box-id={props.id}
      >
        <header class="dag-box-header">
          <NodeCard id={props.id} inHeader />
          <button
            type="button"
            class="dag-box-close"
            aria-label="collapse"
            title="collapse"
            onClick={() => toggle(props.id)}
          >
            ×
          </button>
        </header>
        <div class="dag-box-children">
          <For each={children()}>{(c) => <NodeBox id={c.id} />}</For>
        </div>
      </section>
    </Show>
  )
}

// ─── Edge overlay ───────────────────────────────────────────────────────────

interface EdgePath {
  key: string
  d: string
  blocking: boolean
}

function EdgeLayer(props: { settling: Accessor<boolean> }) {
  const { store, hotEdges, layout } = useDag()

  // Card-shaped obstacles (collapsed cards + box header strips) and foreign
  // box rects, derived once per layout.
  const world = createMemo(() => {
    const lay = layout()
    const cards: { id: string; rect: Rect }[] = []
    const boxes: { id: string; rect: Rect }[] = []
    for (const [id, p] of lay.nodes) {
      if (p.expanded) {
        cards.push({ id, rect: { x: p.abs.x, y: p.abs.y, w: p.abs.w, h: p.headerH } })
        boxes.push({ id, rect: p.abs })
      } else {
        cards.push({ id, rect: p.abs })
      }
    }
    return { cards, boxes }
  })

  const paths = createMemo<EdgePath[]>(() => {
    const lay = layout()
    const { cards, boxes } = world()
    const out: EdgePath[] = []
    for (const e of store.shownEdges()) {
      const s = lay.nodes.get(e.upstreamId)?.abs
      const t = lay.nodes.get(e.downstreamId)?.abs
      if (!s || !t) continue
      const obstacles = cards
        .filter((c) => c.id !== e.upstreamId && c.id !== e.downstreamId)
        .map((c) => c.rect)

      // Intra-container: prefer dagre's route — unless a wide fan-out made it
      // slice through a sibling card, in which case fall back to the
      // Manhattan router (the no-edge-through-a-card rule is hard).
      const dagreRoute = lay.routes.get(e.key)
      if (dagreRoute && !polylineHitsRect(dagreRoute, obstacles)) {
        out.push({ key: e.key, d: roundedPath(dagreRoute), blocking: e.blocking })
        continue
      }

      // Cross-container (or rescued intra): route around cards, penalizing
      // foreign box interiors so channels between boxes win when they exist.
      const sc = { x: s.x + s.w / 2, y: s.y + s.h / 2 }
      const tc = { x: t.x + t.w / 2, y: t.y + t.h / 2 }
      const soft = boxes
        .filter((b) => !rectContains(b.rect, sc) && !rectContains(b.rect, tc))
        .map((b) => b.rect)
      out.push({
        key: e.key,
        d: roundedPath(routeCross(s, t, obstacles, soft)),
        blocking: e.blocking,
      })
    }
    return out
  })

  const edgeClass = (p: EdgePath): string => {
    const parts = ['dag-edge', p.blocking ? 'blocking' : 'satisfied']
    const h = hotEdges()
    if (h !== null) parts.push(h.has(p.key) ? 'hot' : 'cold')
    return parts.join(' ')
  }

  return (
    <svg class={`dag-edges ${props.settling() ? 'settling' : ''}`} aria-hidden="true">
      <defs>
        <marker id="dag-arrow-blocking" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
          <path d="M 0 0 L 10 5 L 0 10 z" fill="#e3645b" />
        </marker>
        <marker id="dag-arrow-ok" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
          <path d="M 0 0 L 10 5 L 0 10 z" fill="#4d8a57" />
        </marker>
      </defs>
      <For each={paths()}>
        {(p) => (
          <g class={edgeClass(p)} data-edge-key={p.key}>
            <path class="dag-edge-hit" d={p.d}
              onMouseEnter={() => store.setHoverEdge(p.key)}
              onMouseLeave={() => store.setHoverEdge(null)}
            />
            <path
              class="dag-edge-line"
              d={p.d}
              marker-end={p.blocking ? 'url(#dag-arrow-blocking)' : 'url(#dag-arrow-ok)'}
            />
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

  // ── Viewport budget — grids wrap inside it so nodes stay on screen ──────
  const [viewportW, setViewportW] = createSignal(
    typeof window !== 'undefined' ? Math.max(320, window.innerWidth) : Infinity,
  )
  const measureViewport = (el: HTMLElement): void => {
    // The scroll container's client width minus the canvas padding (24px×2).
    setViewportW(Math.max(320, el.clientWidth - 48))
  }
  const scrollRef = (el: HTMLDivElement): void => {
    measureViewport(el)
    const vro = new ResizeObserver(() => measureViewport(el))
    vro.observe(el)
    onCleanup(() => vro.disconnect())
  }

  // ── Layout (recomputes when the visible set, edges, sizes, or viewport
  //    change) ───────────────────────────────────────────────────────────────
  const layout = createMemo<DagLayout>(() => {
    const idx = props.store.index()
    if (!idx) return EMPTY_LAYOUT
    const t0 = performance.now()
    const result = computeLayout(
      idx,
      props.store.openSet(),
      props.store.showArchived(),
      props.store.edges(),
      sizes(),
      viewportW(),
    )
    if (typeof window !== 'undefined') {
      ;(window as unknown as { __dagLayoutMs?: number }).__dagLayoutMs =
        performance.now() - t0
    }
    return result
  })

  // Playwright hook (read-only) — mirrors window.__trakStore.
  if (typeof window !== 'undefined') {
    ;(window as unknown as { __dagLayout?: unknown }).__dagLayout = layout
  }

  // ── Expand/collapse with FLIP ─────────────────────────────────────────────
  const [settling, setSettling] = createSignal(false)
  let settleTimer: ReturnType<typeof setTimeout> | undefined

  const toggle = (id: string): void => {
    // The reflow moves cards out from under the cursor and recreates edge
    // elements — pending hover state would stick (mouseleave never fires).
    props.store.setHoverNode(null)
    props.store.setHoverEdge(null)
    withFlip(canvasEl, () => {
      props.store.toggleOpen(id)
      // New cards/headers exist in the DOM now; measure them synchronously so
      // the layout that FLIP inverts against is final.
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

  const roots = createMemo<DagNode[]>(() => {
    const idx = props.store.index()
    if (!idx) return []
    return renderableChildren(idx, idx.rootId, props.store.showArchived())
  })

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
        <div class="dag-scroll" ref={scrollRef}>
          <div class="dag-canvas" ref={canvasEl}>
            <div
              class="dag-root-row"
              style={{ width: px(layout().rootSize.w), height: px(layout().rootSize.h) }}
            >
              <EdgeLayer settling={settling} />
              <For each={roots()}>{(n) => <NodeBox id={n.id} />}</For>
            </div>
          </div>
        </div>
      </Show>
    </DagContext.Provider>
  )
}
