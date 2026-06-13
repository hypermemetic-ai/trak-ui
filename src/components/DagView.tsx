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
//
// Zoom (DAG-only chrome): ctrl/cmd+wheel (and trackpad pinch) scales the
// canvas about the cursor via a scale() transform on .dag-root-row;
// space-drag / middle-drag pans; `0` fits, `1` is 100%; ?z= persists the
// factor (core/zoom.ts holds the math, core/flip.ts the gBCR normalization).

import {
  createContext,
  createEffect,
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
  isUrgent,
  isTerminalStatus,
  neighborhood,
  incidentEdgeKeys,
  subtreeIds,
  type DagNode,
  type VisibleEdge,
} from '@core/dag'
import { EMPTY_LAYOUT, type DagLayout, type Pt, type Rect, type Size } from '@core/layout'
import { LAYOUT_MODES, DEFAULT_LAYOUT_MODE, layoutMode } from '@core/layouts'
import { createPhysicsSim } from '@core/layouts/physics-sim'
import { resetStableLayout } from '@core/stable-layout'
import { routeCross, roundedPath, polylineHitsRect, bezierRoute } from '@core/route'
import { withFlip, FLIP_DURATION_MS } from '@core/flip'
import { clampZoom, wheelZoom, zoomAtPoint, fitZoom, formatZoom, ZOOM_STEP } from '@core/zoom'
import { dagLens, filterMode, lensPasses } from '@core/lens'
import { LensBar } from './LensBar'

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
  const urgentFlag = (): boolean => {
    const f = n()
    return f ? isUrgent(f.meta) : false
  }
  /** Resolution order (TE-6): open work is either blocked (an open
   *  depends_on target) or ready/next. Terminal + archived facets carry
   *  no marker — they're not in the resolution queue. */
  const depState = (): 'ready' | 'blocked' | null => {
    const f = n()
    if (!f) return null
    const s = f.status.toLowerCase()
    if (s === 'archived' || isTerminalStatus(s)) return null
    return store.blocked().has(props.id) ? 'blocked' : 'ready'
  }
  /** Additive hover highlight: in the hovered neighborhood -> halo.
   *  Everything outside stays at full opacity (no dimming, ever). */
  const halo = (): boolean => {
    const h = hot()
    return h !== null && h.has(props.id)
  }

  /** TE-16 fade-mode lens: a card failing the active lens recedes (this is
   *  the FILTER fade — switchable to hide — never the hover). */
  const lensFaded = (): boolean => {
    if (filterMode() !== 'fade') return false
    const l = dagLens()
    if (l === 'all') return false
    const f = n()
    return f ? !lensPasses(l, f, store.blocked()) : false
  }

  const classes = (): string => {
    const f = n()
    const parts = ['dag-node', 'placed', f ? statusClass(f.status) : 'st-other']
    if (filled()) parts.push('fill')
    if (isOpen()) parts.push('open')
    if (store.selected() === props.id) parts.push('selected')
    if (f && f.status.toLowerCase() === 'archived') parts.push('archived')
    if (halo()) parts.push('halo')
    if (urgentFlag()) parts.push('urgent')
    if (lensFaded()) parts.push('lens-faded')
    const dep = depState()
    if (dep) parts.push(`dep-${dep}`)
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
      // TE-8 cross-link: a card body click opens the facet's DOSSIER (the
      // primary document page). The ?sel side panel remains for deep links
      // and inbox/dossier → canvas jumps.
      onClick={() => store.openDossier(props.id)}
      onMouseEnter={() => store.setHoverNode(props.id)}
      onMouseLeave={() => store.setHoverNode(null)}
    >
      <span class="dag-dot" title={n()?.status ?? ''} />
      <Show when={depState()}>
        {(dep) => (
          <span
            class={`dag-dep ${dep()}`}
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
      <Show when={urgentFlag()}>
        <span class="dag-urgent" title="urgent">
          ⚑
        </span>
      </Show>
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
  /** TE-16 hide-mode: a dashed stand-in for a chain through hidden nodes. */
  elided?: boolean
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
        out.push({
          key: e.key,
          d,
          kind: e.blocking ? 'blocking' : 'satisfied',
          dep: true,
          elided: e.elided,
        })
      }
    }
    return out
  })

  // relates_to edges (TE-11): dimmed, dashed decoration between visible
  // nodes. Never ranked by the layout, never hover/hide participants —
  // a separate render path (data-rel-key) so the dep-edge suites' selector
  // contracts ([data-edge-key]) are untouched.
  const relPaths = createMemo<{ key: string; d: string }[]>(() => {
    const lay = layout()
    const out: { key: string; d: string }[] = []
    for (const e of store.shownRelates()) {
      const s = lay.nodes.get(e.aId)?.abs
      const t = lay.nodes.get(e.bId)?.abs
      if (!s || !t) continue
      out.push({ key: e.key, d: bezierRoute(s, t) })
    }
    return out
  })

  // Additive highlight only: hovered edges brighten/thicken, everything
  // else keeps its resting style (no cold/dim state).
  const edgeClass = (p: EdgePath): string => {
    const parts = ['dag-edge', p.kind]
    if (p.elided) parts.push('elided')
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
      {/* relates_to decoration UNDER the dependency edges */}
      <For each={relPaths()}>
        {(p) => <path class="dag-rel-edge" data-rel-key={p.key} d={p.d} />}
      </For>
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
  // (World-coordinate budget: zoom is a pure view transform and deliberately
  // does NOT re-wrap the layout — same discipline as window resizes.)
  const CANVAS_PAD = 24 // .dag-canvas padding (px)
  const [viewportW, setViewportW] = createSignal(
    typeof window !== 'undefined' ? Math.max(320, window.innerWidth) : Infinity,
  )
  const [viewportH, setViewportH] = createSignal(
    typeof window !== 'undefined' ? Math.max(320, window.innerHeight) : 800,
  )
  const measureViewport = (el: HTMLElement): void => {
    // The scroll container's client size minus the canvas padding (24px×2).
    setViewportW(Math.max(320, el.clientWidth - 2 * CANVAS_PAD))
    setViewportH(Math.max(320, el.clientHeight - 2 * CANVAS_PAD))
  }

  // ── Zoom + pan (DAG-only chrome; ?z= persists the factor) ────────────────
  // The canvas content scales via transform: scale(z) on .dag-root-row
  // (transform-origin 0 0) inside a sizing box that carries the SCALED
  // dimensions — the scroll area always matches the visual content, and
  // normal scrolling keeps working at any zoom. Cards, the SVG edge
  // overlay, halos and click targets all live INSIDE the transform, so
  // their geometry stays mutually consistent for free; only gBCR consumers
  // (core/flip.ts) normalize by the factor.
  const zoom = (): number => props.store.zoom()
  let scrollEl: HTMLDivElement | undefined

  /** Cursor-anchored zoom step: apply the factor, then correct the scroll
   *  so the world point under `client` stays put. Solid applies the signal
   *  synchronously, so the scaled sizing box is final when we re-scroll. */
  const zoomTo = (raw: number, client?: { x: number; y: number }): void => {
    const el = scrollEl
    const cur = untrack(zoom)
    const next = clampZoom(raw) // the scroll math must see the stored value
    if (!el || next === cur) return
    const r = el.getBoundingClientRect()
    const point = client
      ? { x: client.x - r.left, y: client.y - r.top }
      : { x: el.clientWidth / 2, y: el.clientHeight / 2 }
    const s = zoomAtPoint({
      zoom: cur,
      nextZoom: next,
      point,
      scroll: { left: el.scrollLeft, top: el.scrollTop },
      pad: CANVAS_PAD,
    })
    props.store.setZoom(next)
    el.scrollLeft = s.left
    el.scrollTop = s.top
  }

  /** Zoom-to-fit the visible node set (keyboard `0` / the ⤢ button). */
  const fit = (): void => {
    const el = scrollEl
    if (!el) return
    const size = untrack(layout).rootSize
    props.store.setZoom(fitZoom(size, { w: viewportW(), h: viewportH() }))
    el.scrollTo({ left: 0, top: 0 })
  }

  // Pan: space-drag or middle-drag scrolls the container (normal wheel /
  // trackpad scrolling is untouched). A pan that actually moved suppresses
  // the click so releasing over a card doesn't select it.
  const [spaceHeld, setSpaceHeld] = createSignal(false)
  const [panning, setPanning] = createSignal(false)
  let panStart: { x: number; y: number; left: number; top: number } | null = null
  let panMoved = false
  // Physics fling state (mode()==='physics'): the node grabbed by the cursor.
  let physGrab: { id: string; x: number; y: number; moved: boolean } | null = null

  const isEditable = (t: EventTarget | null): boolean => {
    const el = t as HTMLElement | null
    if (!el) return false
    const tag = el.tagName
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
  }

  onMount(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (isEditable(e.target) || e.metaKey || e.ctrlKey || e.altKey) return
      if (e.code === 'Space') {
        // Hold to arm the pan; swallow the page-scroll default.
        setSpaceHeld(true)
        e.preventDefault()
        return
      }
      if (e.key === '0') {
        fit()
        e.preventDefault()
      } else if (e.key === '1') {
        zoomTo(1)
        e.preventDefault()
      } else if (e.key === '-' || e.key === '_') {
        zoomTo(untrack(zoom) / ZOOM_STEP)
        e.preventDefault()
      } else if (e.key === '=' || e.key === '+') {
        zoomTo(untrack(zoom) * ZOOM_STEP)
        e.preventDefault()
      } else if (e.key === '[') {
        // Shallower: dial the nesting depth down (mirrors the zoom keys).
        stepDepth(-1)
        e.preventDefault()
      } else if (e.key === ']') {
        // Deeper: dial the nesting depth up (toward All).
        stepDepth(1)
        e.preventDefault()
      }
    }
    const onKeyUp = (e: KeyboardEvent): void => {
      if (e.code === 'Space') setSpaceHeld(false)
    }
    const onBlur = (): void => {
      setSpaceHeld(false)
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    onCleanup(() => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    })
  })

  const scrollRef = (el: HTMLDivElement): void => {
    scrollEl = el
    measureViewport(el)
    const vro = new ResizeObserver(() => measureViewport(el))
    vro.observe(el)
    onCleanup(() => vro.disconnect())

    // ctrl/cmd+wheel and trackpad pinch (which arrives as ctrl+wheel) zoom
    // about the cursor. Native listener: preventDefault needs passive:false.
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return // plain scroll stays scroll
      e.preventDefault()
      zoomTo(wheelZoom(untrack(zoom), e.deltaY), { x: e.clientX, y: e.clientY })
    }
    el.addEventListener('wheel', onWheel, { passive: false })

    const onPointerDown = (e: PointerEvent): void => {
      const middle = e.button === 1
      const spacePan = e.button === 0 && untrack(spaceHeld)
      // Physics fling: a left press on a node CARD (not on its chips/buttons,
      // not while a pan is armed) grabs that node. Falls through to the normal
      // pan/click plumbing otherwise.
      if (
        e.button === 0 &&
        !spacePan &&
        untrack(isPhysics) &&
        !untrack(spaceHeld)
      ) {
        const card = (e.target as HTMLElement | null)?.closest<HTMLElement>(
          '[data-node-id]',
        )
        // Buttons inside the card (expand chip, machine toggle) keep working.
        const onControl = (e.target as HTMLElement | null)?.closest(
          'button, a, input, select',
        )
        const id = card?.getAttribute('data-node-id')
        if (card && id && !onControl) {
          const w = clientToWorld(e.clientX, e.clientY)
          if (w) {
            e.preventDefault()
            physGrab = { id, x: e.clientX, y: e.clientY, moved: false }
            sim.grab(id, w)
            setPhysDragging(true)
            requestPhysicsTick()
            el.setPointerCapture(e.pointerId)
            return
          }
        }
      }
      if (!middle && !spacePan) return
      e.preventDefault()
      e.stopPropagation()
      panStart = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop }
      panMoved = false
      setPanning(true)
      el.setPointerCapture(e.pointerId)
    }
    const onPointerMove = (e: PointerEvent): void => {
      if (physGrab) {
        const dx = e.clientX - physGrab.x
        const dy = e.clientY - physGrab.y
        if (Math.abs(dx) + Math.abs(dy) > 3) physGrab.moved = true
        const w = clientToWorld(e.clientX, e.clientY)
        if (w) sim.drag(w)
        requestPhysicsTick()
        return
      }
      if (!panStart) return
      const dx = e.clientX - panStart.x
      const dy = e.clientY - panStart.y
      if (Math.abs(dx) + Math.abs(dy) > 3) panMoved = true
      el.scrollLeft = panStart.left - dx
      el.scrollTop = panStart.top - dy
    }
    const endPan = (e: PointerEvent): void => {
      if (physGrab) {
        // A real drag suppresses the trailing card click (reuse panMoved, the
        // click-capture's suppression channel); a click without movement still
        // navigates / selects the node.
        if (physGrab.moved) panMoved = true
        physGrab = null
        sim.release()
        setPhysDragging(false)
        requestPhysicsTick()
        if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId)
        return
      }
      if (!panStart) return
      panStart = null
      setPanning(false)
      if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId)
    }
    // Capture phase so a space-drag never reaches card click handlers; the
    // trailing click is swallowed only when the pointer actually panned.
    const onClickCapture = (e: MouseEvent): void => {
      if (!panMoved) return
      panMoved = false
      e.preventDefault()
      e.stopPropagation()
    }
    // Middle-button auto-scroll fires off mousedown's default — kill it too.
    const onMouseDown = (e: MouseEvent): void => {
      if (e.button === 1) e.preventDefault()
    }
    el.addEventListener('pointerdown', onPointerDown, true)
    el.addEventListener('pointermove', onPointerMove)
    el.addEventListener('pointerup', endPan)
    el.addEventListener('pointercancel', endPan)
    el.addEventListener('click', onClickCapture, true)
    el.addEventListener('mousedown', onMouseDown)
    onCleanup(() => {
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('pointerdown', onPointerDown, true)
      el.removeEventListener('pointermove', onPointerMove)
      el.removeEventListener('pointerup', endPan)
      el.removeEventListener('pointercancel', endPan)
      el.removeEventListener('click', onClickCapture, true)
      el.removeEventListener('mousedown', onMouseDown)
    })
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

  // ── Live physics (DAG-LAB/physics) ────────────────────────────────────────
  // The pure-compute contract can't animate, so the `physics` mode layers a
  // stateful force sim driven by a requestAnimationFrame loop here: step() the
  // sim each frame, push its layout() into `physicsLayout`, and the `layout`
  // memo returns THAT instead of the one-shot compute while in physics mode.
  // Fully isolated behind mode()==='physics' — the other modes are untouched.
  const sim = createPhysicsSim()
  const [physicsLayout, setPhysicsLayout] = createSignal<DagLayout>(EMPTY_LAYOUT)
  const isPhysics = (): boolean => mode() === 'physics'

  /** The pointer is mid-fling on a node (set by the card pointer handlers). */
  const [physDragging, setPhysDragging] = createSignal(false)

  const computeStatic = (): DagLayout => {
    const idx = props.store.dagIndex()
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
  }

  const layout = createMemo<DagLayout>(() => {
    layoutEpoch()
    // The canvas index is the union re-rooted at the picked tree (TE-11);
    // with the default (Workload) it is the union index unchanged.
    if (isPhysics()) return physicsLayout()
    return computeStatic()
  })

  // Seed the sim whenever the graph inputs change while physics is active.
  // (Read every input so this effect tracks them; the seed preserves the
  // positions of surviving nodes so a tweak doesn't teleport the whole graph.)
  createEffect(() => {
    if (!isPhysics()) return
    const idx = props.store.dagIndex()
    const input = {
      index: idx,
      open: props.store.openSet(),
      showArchived: props.store.showArchived(),
      edges: props.store.edges(),
      sizes: sizes(),
      viewportW: viewportW(),
      viewportH: viewportH(),
    }
    layoutEpoch()
    if (!idx) {
      setPhysicsLayout(EMPTY_LAYOUT)
      return
    }
    sim.seed({ ...input, index: idx })
    setPhysicsLayout(sim.layout())
    requestPhysicsTick()
  })

  // The rAF loop: step + publish while not settled (or while dragging).
  // Idles itself when the sim comes to rest to spare the CPU; restarts on a
  // drag or a reseed via requestPhysicsTick().
  let rafId: number | null = null
  const physicsFrame = (): void => {
    rafId = null
    if (!untrack(isPhysics)) return
    sim.step()
    setPhysicsLayout(sim.layout())
    if (!sim.settled() || untrack(physDragging)) {
      rafId = requestAnimationFrame(physicsFrame)
    }
  }
  const requestPhysicsTick = (): void => {
    if (rafId === null && typeof requestAnimationFrame !== 'undefined') {
      rafId = requestAnimationFrame(physicsFrame)
    }
  }
  const stopPhysics = (): void => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId)
      rafId = null
    }
  }
  // Stop the loop when leaving physics mode.
  createEffect(() => {
    if (!isPhysics()) stopPhysics()
  })
  onCleanup(stopPhysics)

  /** Pointer client coords → WORLD coords (inverse of zoomAtPoint's
   *  world=(scroll+pointer-pad)/zoom). Layout is normalized to a (0,0)
   *  origin with a 24px pad, so this matches the rendered card positions. */
  const clientToWorld = (clientX: number, clientY: number): Pt | null => {
    const el = scrollEl
    if (!el) return null
    const r = el.getBoundingClientRect()
    const z = untrack(zoom)
    return {
      x: (el.scrollLeft + (clientX - r.left) - CANVAS_PAD) / z,
      y: (el.scrollTop + (clientY - r.top) - CANVAS_PAD) / z,
    }
  }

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
    withFlip(
      canvasEl,
      () => {
        mutate()
        // New cards exist in the DOM now; measure them synchronously so the
        // layout that FLIP inverts against is final.
        readSizes()
      },
      // gBCR deltas come back scaled by the canvas zoom — normalize so the
      // inversion is exact at any factor (the 0px-drift discipline holds
      // at 0.5× too).
      untrack(zoom),
    )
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

  // ── Nesting-depth picker ──────────────────────────────────────────────────
  // Changing the depth reshapes the visible set, so route it through the FLIP
  // reflow (cards glide to their new homes). Infinity = the open-driven "All".
  const setDepth = (d: number): void => {
    if (d === untrack(() => props.store.dagDepth())) return
    reflow(() => props.store.setDagDepth(d))
  }
  /** The depth rungs the picker offers: 1..maxDepth, then "All". maxDepth is
   *  the deepest level in the current tree; a flat tree (≤1) gets just All. */
  const depthRungs = createMemo<number[]>(() => {
    const max = props.store.maxDepth()
    if (max <= 1) return []
    return Array.from({ length: max - 1 }, (_, i) => i + 1)
  })
  /** Step the current depth by ±1 within [1, maxDepth] ∪ {All}. Stepping past
   *  the deepest rung lands on All; stepping shallower from All lands on the
   *  deepest finite rung. */
  const stepDepth = (delta: number): void => {
    const max = untrack(() => props.store.maxDepth())
    if (max <= 1) return
    const cur = untrack(() => props.store.dagDepth())
    if (!Number.isFinite(cur)) {
      // From All: shallower (delta<0) → deepest finite rung; deeper → stay All.
      if (delta < 0) setDepth(max - 1)
      return
    }
    const next = cur + delta
    if (next < 1) return
    if (next >= max) setDepth(Infinity)
    else setDepth(next)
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

  // ── Root as scope (TE-6, root-aware since TE-11) ──────────────────────────
  // The picked tree's root presents as the scope housing the work — a
  // container header the dependency-ordered graph hangs under. Counts
  // summarize the resolution state of THAT root's subtree (the union map
  // may hold several trees).
  const scopeTitle = (): string => {
    const rid = props.store.dagRootId()
    if (!rid) return 'Workload'
    return (
      props.store.node(rid)?.title ||
      props.store.roots().find((r) => r.id === rid)?.title ||
      'Workload'
    )
  }
  const scopeStats = createMemo(() => {
    const idx = props.store.dagIndex()
    const out = { total: 0, ready: 0, blocked: 0, done: 0 }
    if (!idx) return out
    const blocked = props.store.blocked()
    const scope = subtreeIds(idx, idx.rootId)
    for (const id of scope) {
      const n = idx.byId.get(id)
      if (!n) continue
      const s = n.status.toLowerCase()
      if (s === 'archived') continue
      out.total++
      if (isTerminalStatus(s)) out.done++
      else if (blocked.has(id)) out.blocked++
      else out.ready++
    }
    return out
  })

  // ── Tree root picker (TE-11) ──────────────────────────────────────────────
  const switchRoot = (rid: string): void => {
    if (rid === untrack(() => props.store.dagRootId())) return
    reflow(() => props.store.setDagRoot(rid))
  }
  /** The picked tree's subtree is in the union map (loads lazily after a
   *  switch — the canvas shows a loading note until it lands). */
  const canvasReady = (): boolean => {
    const rid = props.store.dagRootId()
    return !!rid && props.store.loadedRoots().has(rid)
  }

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
                No <strong>Workload</strong> root facet found (looking for a
                non-archived root facet titled “Workload” in facet.list).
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
          <header class="dag-scope" data-scope-id={props.store.dagRootId() ?? ''}>
            <span class="dag-scope-label">scope</span>
            <span class="dag-scope-title">{scopeTitle()}</span>
            {/* Tree root picker (TE-11): every non-archived root, Workload
                default. Switching lazy-loads the tree. */}
            <Show when={props.store.roots().length > 1}>
              <select
                class="dag-root-pick"
                title="pick which tree the canvas shows"
                value={props.store.dagRootId() ?? ''}
                onChange={(e) => switchRoot(e.currentTarget.value)}
              >
                <For each={props.store.roots()}>
                  {(r) => <option value={r.id}>{r.title}</option>}
                </For>
              </select>
            </Show>
            <span class="dag-scope-stats">
              {scopeStats().total} items · {scopeStats().ready} ready ·{' '}
              {scopeStats().blocked} blocked · {scopeStats().done} done
            </span>
          </header>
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
          {/* Nesting-depth picker: dial the "All" view down to N containment
              levels. Only shown when the tree is deeper than one level. */}
          <Show when={depthRungs().length > 0}>
            <div
              class="dag-depth-ctrl"
              title="how many nesting levels to render (keys: [ shallower, ] deeper)"
            >
              <span class="dag-depth-label">depth</span>
              <For each={depthRungs()}>
                {(d) => (
                  <button
                    type="button"
                    class={`dag-depth-rung ${
                      props.store.dagDepth() === d ? 'active' : ''
                    }`}
                    title={`show ${d} nesting level${d === 1 ? '' : 's'} deep`}
                    aria-pressed={props.store.dagDepth() === d}
                    onClick={() => setDepth(d)}
                  >
                    {d}
                  </button>
                )}
              </For>
              <button
                type="button"
                class={`dag-depth-rung dag-depth-all ${
                  Number.isFinite(props.store.dagDepth()) ? '' : 'active'
                }`}
                title="show the whole tree (no depth limit)"
                aria-pressed={!Number.isFinite(props.store.dagDepth())}
                onClick={() => setDepth(Infinity)}
              >
                All
              </button>
            </div>
          </Show>
          {/* TE-16: one-click lenses + the fade|hide filter mode. Hide-mode
              prunes the canvas index itself — the layout shrinks. */}
          <div class="dag-lens-row">
            <LensBar withMode />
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
          <div class="dag-zoom-ctrl" data-zoom={formatZoom(zoom())}>
            <button
              type="button"
              class="dag-zoom-out"
              title="zoom out (ctrl/cmd+wheel)"
              onClick={() => zoomTo(untrack(zoom) / ZOOM_STEP)}
            >
              −
            </button>
            <button
              type="button"
              class="dag-zoom-level"
              title="reset to 100% (key: 1)"
              onClick={() => zoomTo(1)}
            >
              {Math.round(zoom() * 100)}%
            </button>
            <button
              type="button"
              class="dag-zoom-in"
              title="zoom in (ctrl/cmd+wheel)"
              onClick={() => zoomTo(untrack(zoom) * ZOOM_STEP)}
            >
              +
            </button>
            <button
              type="button"
              class="dag-zoom-fit"
              title="zoom to fit the visible nodes (key: 0)"
              onClick={fit}
            >
              ⤢ fit
            </button>
          </div>
          <Show when={!canvasReady()}>
            <div class="dag-root-loading meta">loading {scopeTitle()}…</div>
          </Show>
          <div
            class={`dag-scroll ${panning() ? 'panning' : spaceHeld() ? 'pannable' : ''} ${
              isPhysics() ? 'physics' : ''
            } ${physDragging() ? 'flinging' : ''}`}
            ref={scrollRef}
          >
            <div class="dag-canvas" ref={canvasEl}>
              {/* Sizing box carries the SCALED dimensions so the scrollable
                  area tracks the visual content at every zoom factor. */}
              <div
                class="dag-zoom-box"
                style={{
                  width: px(layout().rootSize.w * zoom()),
                  height: px(layout().rootSize.h * zoom()),
                }}
              >
                <div
                  class="dag-root-row"
                  style={{
                    width: px(layout().rootSize.w),
                    height: px(layout().rootSize.h),
                    transform: `scale(${zoom()})`,
                  }}
                >
                  <ZoneLayer />
                  <EdgeLayer settling={settling} />
                  <For each={flat()}>{(id) => <NodeCard id={id} />}</For>
                </div>
              </div>
            </div>
          </div>
        </div>
      </Show>
    </DagContext.Provider>
  )
}
