// The Workload execution DAG — the app's single view.
//
// Layout: nested HTML containers (flex), NOT force-direction. A collapsed
// facet is a card; an expanded facet becomes a bounded box whose header is
// the facet's own card, with its children laid out inside — recursively, to
// any depth. Expansion/collapse reflows the whole canvas with FLIP-style
// transitions (core/flip.ts); depends_on edges are drawn by an absolutely
// positioned SVG overlay that measures node anchors with
// getBoundingClientRect and re-measures in a rAF burst while layout settles
// (plus a ResizeObserver for anything else that moves the canvas).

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
  type Accessor,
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
import { withFlip, FLIP_DURATION_MS } from '@core/flip'

interface DagCtx {
  store: WorkloadStore
  /** Expand/collapse with FLIP reflow animation. */
  toggle: (id: string) => void
  /** Hover neighborhood (null = nothing hovered, nobody dims). */
  hot: Accessor<Set<string> | null>
  hotEdges: Accessor<Set<string> | null>
}

const DagContext = createContext<DagCtx>()

function useDag(): DagCtx {
  const ctx = useContext(DagContext)
  if (!ctx) throw new Error('DagContext missing')
  return ctx
}

// ─── Node card ──────────────────────────────────────────────────────────────

function NodeCard(props: { id: string; inHeader?: boolean }) {
  const { store, toggle, hot } = useDag()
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
    if (store.selected() === props.id) parts.push('selected')
    if (f && f.status.toLowerCase() === 'archived') parts.push('archived')
    if (dimmed()) parts.push('dim')
    return parts.join(' ')
  }

  return (
    <div
      class={classes()}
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
  const { store, toggle } = useDag()
  const children = createMemo<DagNode[]>(() => {
    const idx = store.index()
    return idx ? renderableChildren(idx, props.id, store.showArchived()) : []
  })
  const expanded = (): boolean => store.openSet().has(props.id) && children().length > 0

  return (
    <Show when={expanded()} fallback={<NodeCard id={props.id} />}>
      <section class="dag-box" data-flip-id={`box:${props.id}`} data-box-id={props.id}>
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

function routeEdge(s: DOMRect, t: DOMRect, origin: DOMRect): string {
  const sx = { cx: s.left + s.width / 2 - origin.left, cy: s.top + s.height / 2 - origin.top }
  const tx = { cx: t.left + t.width / 2 - origin.left, cy: t.top + t.height / 2 - origin.top }
  const dx = tx.cx - sx.cx
  const dy = tx.cy - sx.cy

  if (Math.abs(dx) >= Math.abs(dy)) {
    // Horizontal exit/entry.
    const sgn = dx >= 0 ? 1 : -1
    const x1 = sx.cx + (sgn * s.width) / 2
    const y1 = sx.cy
    const x2 = tx.cx - (sgn * t.width) / 2
    const y2 = tx.cy
    const o = Math.min(Math.max(Math.abs(x2 - x1) / 2, 32), 180) * sgn
    return `M ${x1} ${y1} C ${x1 + o} ${y1}, ${x2 - o} ${y2}, ${x2} ${y2}`
  }
  // Vertical exit/entry.
  const sgn = dy >= 0 ? 1 : -1
  const x1 = sx.cx
  const y1 = sx.cy + (sgn * s.height) / 2
  const x2 = tx.cx
  const y2 = tx.cy - (sgn * t.height) / 2
  const o = Math.min(Math.max(Math.abs(y2 - y1) / 2, 32), 180) * sgn
  return `M ${x1} ${y1} C ${x1} ${y1 + o}, ${x2} ${y2 - o}, ${x2} ${y2}`
}

function EdgeLayer(props: { canvas: () => HTMLElement | undefined }) {
  const { store, hotEdges } = useDag()
  const [paths, setPaths] = createSignal<EdgePath[]>([])

  const measure = (): void => {
    const canvas = props.canvas()
    if (!canvas) return
    const origin = canvas.getBoundingClientRect()
    const out: EdgePath[] = []
    for (const e of store.shownEdges()) {
      const fromEl = canvas.querySelector<HTMLElement>(`[data-node-anchor="${e.upstreamId}"]`)
      const toEl = canvas.querySelector<HTMLElement>(`[data-node-anchor="${e.downstreamId}"]`)
      if (!fromEl || !toEl) continue
      out.push({
        key: e.key,
        d: routeEdge(fromEl.getBoundingClientRect(), toEl.getBoundingClientRect(), origin),
        blocking: e.blocking,
      })
    }
    setPaths(out)
  }

  // rAF burst: re-measure every frame while layout is settling (FLIP
  // transitions move anchors for ~320ms), then go quiet.
  let rafId = 0
  let burstUntil = 0
  const tick = (): void => {
    rafId = requestAnimationFrame(() => {
      measure()
      if (performance.now() < burstUntil) tick()
      else rafId = 0
    })
  }
  const burst = (ms: number): void => {
    burstUntil = Math.max(burstUntil, performance.now() + ms)
    if (!rafId) tick()
  }

  createEffect(() => {
    // Track everything that can move anchors or change the edge set.
    store.shownEdges()
    store.open()
    store.showArchived()
    burst(FLIP_DURATION_MS + 150)
  })

  onMount(() => {
    const canvas = props.canvas()
    const ro = new ResizeObserver(() => burst(80))
    if (canvas) ro.observe(canvas)
    const onResize = (): void => burst(80)
    window.addEventListener('resize', onResize)
    // transitionend from any FLIP'd element → settle measurement.
    const onTransitionEnd = (): void => burst(32)
    canvas?.addEventListener('transitionend', onTransitionEnd)
    onCleanup(() => {
      ro.disconnect()
      window.removeEventListener('resize', onResize)
      canvas?.removeEventListener('transitionend', onTransitionEnd)
      if (rafId) cancelAnimationFrame(rafId)
    })
  })

  const edgeClass = (p: EdgePath): string => {
    const parts = ['dag-edge', p.blocking ? 'blocking' : 'satisfied']
    const h = hotEdges()
    if (h !== null) parts.push(h.has(p.key) ? 'hot' : 'cold')
    return parts.join(' ')
  }

  return (
    <svg class="dag-edges" aria-hidden="true">
      <defs>
        <marker id="dag-arrow-blocking" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M 0 0 L 10 5 L 0 10 z" fill="#e3645b" />
        </marker>
        <marker id="dag-arrow-ok" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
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

  const toggle = (id: string): void => {
    withFlip(canvasEl, () => props.store.toggleOpen(id))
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

  const ctx: DagCtx = { store: props.store, toggle, hot, hotEdges }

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
        <div class="dag-scroll">
          <div class="dag-canvas" ref={canvasEl}>
            <EdgeLayer canvas={() => canvasEl} />
            <div class="dag-root-row">
              <For each={roots()}>{(n) => <NodeBox id={n.id} />}</For>
            </div>
          </div>
        </div>
      </Show>
    </DagContext.Provider>
  )
}
