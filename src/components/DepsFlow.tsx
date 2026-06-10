// Dependency flow — the old top-level FlowView absorbed into the detail
// panel's "deps" tab. The focal facet is the selected facet, full stop: the
// "click a node somewhere else, then switch tabs" dance is gone. Layout and
// rendering logic are unchanged from FlowView.

import { Show, For, createSignal, createMemo, createEffect } from 'solid-js'
import { loadFlow, type FlowGraph, type FlowNode } from '@core/dep-flow'
import type { TrakConnection } from '@core/connection'

// Status → fill color. Mirrors the badge palette in styles.css; statuses
// not listed fall back to the neutral chrome color.
const STATUS_COLORS: Record<string, string> = {
  done: '#1a7f37',
  in_progress: '#bf8700',
  blocked: '#cf222e',
  open: '#30363d',
  active: '#3fb950',
  decided: '#58a6ff',
  epic: '#a371f7',
}

// Layout constants — chosen so labels stay readable at default zoom. The
// panel is narrower than the old full-page flow view; bigger graphs scroll
// within .flow-canvas-wrap.
const NODE_W = 200
const NODE_H = 50
const LAYER_GAP = 100
const SIBLING_GAP = 30

// Children band — chip-style pills below the dep layering, visually a
// separate group (containment, not dependency).
const CHILD_W = 170
const CHILD_H = 34
const CHILD_GAP = 10
const CHILD_BAND_HEADER = 30 // separator + "children" label
const CHILD_COLOR = '#a371f7' // containment purple, matches the epic badge
const CHILD_CAP = 20 // hard display cap; "+N more" chip covers the rest

interface PositionedNode extends FlowNode {
  x: number
  y: number
}

interface PositionedFlow {
  nodes: PositionedNode[]
  edges: { fromId: string; toId: string; kind: 'depends_on' }[]
  width: number
  height: number
  criticalPath: Set<string>
  focal: FlowNode | null
}

/** Summary of a child facet (containment). Fetched once per selection by the
 *  DetailPanel (shared with the children tab) and passed in — DepsFlow never
 *  fetches children itself. */
export interface ChildSummary {
  id: string
  title: string
  status: string
  childCount: number
}

interface PositionedChild extends ChildSummary {
  x: number
  y: number
}

interface ChildBand {
  chips: PositionedChild[]
  /** Children hidden past the display cap. */
  overflow: number
  /** Position for the "+N more" chip (only when overflow > 0). */
  overflowPos: { x: number; y: number } | null
  /** y of the separator line (top of the band). 0 height = no band. */
  top: number
  height: number
}

export interface DepsFlowProps {
  conn: TrakConnection
  focalId: string
  /** Children of the focal facet (null = still loading). Owned by the
   *  DetailPanel so the children tab and this band share one fetch. */
  childFacets: ChildSummary[] | null
  /** Select another facet (clicking a node in the flow). */
  onNavigate?: (facetId: string) => void
}

export function DepsFlow(props: DepsFlowProps) {
  const [flow, setFlow] = createSignal<FlowGraph | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [transitive, setTransitive] = createSignal(true)

  // Reload whenever the focal id or transitive toggle changes. Clear the
  // previous facet's graph immediately — with the sticky deps tab the panel
  // stays mounted across selection changes, and the old diagram must not
  // flash while the new one resolves.
  createEffect(() => {
    const focalId = props.focalId
    const wantTransitive = transitive()
    setFlow(null)
    setLoading(true)
    void (async () => {
      try {
        const f = await loadFlow(props.conn, focalId, {
          transitive: wantTransitive,
        })
        // Drop stale resolutions — the user may have clicked through to
        // another facet while this BFS was in flight.
        if (props.focalId !== focalId) return
        setFlow(f)
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[trak/flow] load failed', err)
      } finally {
        if (props.focalId === focalId) setLoading(false)
      }
    })()
  })

  // Loading covers BOTH the dep BFS and the (DetailPanel-owned) children
  // fetch — the diagram appears once, complete, instead of in two pops.
  const busy = (): boolean => loading() || props.childFacets === null

  // Compute per-layer positions. Layers are sorted top-to-bottom from
  // most-upstream (most negative) to most-downstream (most positive).
  const positioned = createMemo<PositionedFlow>(() => {
    const f = flow()
    if (!f || f.nodes.length === 0) {
      return {
        nodes: [],
        edges: [],
        width: 0,
        height: 0,
        criticalPath: new Set(),
        focal: null,
      }
    }

    const byLayer = new Map<number, FlowNode[]>()
    for (const n of f.nodes) {
      const arr = byLayer.get(n.layer) ?? []
      arr.push(n)
      byLayer.set(n.layer, arr)
    }

    const layers = Array.from(byLayer.keys()).sort((a, b) => a - b)
    const widths = Array.from(byLayer.values()).map((arr) => arr.length)
    const maxNodesInLayer = widths.length === 0 ? 0 : Math.max(...widths)
    const width = Math.max(
      maxNodesInLayer * (NODE_W + SIBLING_GAP) + SIBLING_GAP,
      NODE_W + 2 * SIBLING_GAP,
    )
    const height = layers.length * (NODE_H + LAYER_GAP) + LAYER_GAP

    const positions = new Map<string, { x: number; y: number }>()
    for (let li = 0; li < layers.length; li++) {
      const layer = layers[li]!
      const arr = byLayer
        .get(layer)!
        .slice()
        .sort((a, b) => a.title.localeCompare(b.title))
      const layerWidth = arr.length * (NODE_W + SIBLING_GAP) - SIBLING_GAP
      const startX = (width - layerWidth) / 2
      const y = li * (NODE_H + LAYER_GAP) + LAYER_GAP / 2
      for (let i = 0; i < arr.length; i++) {
        positions.set(arr[i]!.id, {
          x: startX + i * (NODE_W + SIBLING_GAP),
          y,
        })
      }
    }

    return {
      nodes: f.nodes
        .map((n) => {
          const p = positions.get(n.id)
          if (!p) return null
          return { ...n, x: p.x, y: p.y }
        })
        .filter((n): n is PositionedNode => n !== null),
      edges: f.edges,
      width,
      height,
      criticalPath: f.criticalPath,
      focal: f.focal,
    }
  })

  // ── Children band ────────────────────────────────────────────────────────
  // Ids already placed as dep nodes. Children that also have dep edges in
  // the diagram appear ONCE: dep position wins, the band skips them, and the
  // dep node gets a subtle child marker (purple corner dot) instead.
  const depNodeIds = createMemo<Set<string>>(
    () => new Set((flow()?.nodes ?? []).map((n) => n.id)),
  )
  const childIds = createMemo<Set<string>>(
    () => new Set((props.childFacets ?? []).map((c) => c.id)),
  )
  const visibleChildren = createMemo<ChildSummary[]>(() =>
    (props.childFacets ?? []).filter((c) => !depNodeIds().has(c.id)),
  )

  // Overall canvas width: the dep layout's width, widened to fit at least
  // two child chips per row when the band is present.
  const svgWidth = createMemo<number>(() => {
    const w = positioned().width
    if (visibleChildren().length === 0) return w
    return Math.max(w, 2 * (CHILD_W + CHILD_GAP) + 2 * CHILD_GAP)
  })

  // Chip layout: rows wrap at the canvas width, centered like dep layers.
  // Capped at CHILD_CAP; the remainder collapses into a "+N more" chip.
  const childBand = createMemo<ChildBand>(() => {
    const top = positioned().height
    const kids = visibleChildren()
    if (kids.length === 0) {
      return { chips: [], overflow: 0, overflowPos: null, top, height: 0 }
    }
    const width = svgWidth()
    const shown = kids.slice(0, CHILD_CAP)
    const overflow = kids.length - shown.length
    const slots = shown.length + (overflow > 0 ? 1 : 0)
    const perRow = Math.max(1, Math.floor((width - CHILD_GAP) / (CHILD_W + CHILD_GAP)))
    const rowWidth = Math.min(slots, perRow) * (CHILD_W + CHILD_GAP) - CHILD_GAP
    const startX = Math.max(CHILD_GAP, (width - rowWidth) / 2)
    const posAt = (i: number) => ({
      x: startX + (i % perRow) * (CHILD_W + CHILD_GAP),
      y: top + CHILD_BAND_HEADER + Math.floor(i / perRow) * (CHILD_H + CHILD_GAP),
    })
    return {
      chips: shown.map((c, i) => ({ ...c, ...posAt(i) })),
      overflow,
      overflowPos: overflow > 0 ? posAt(shown.length) : null,
      top,
      height:
        CHILD_BAND_HEADER +
        Math.ceil(slots / perRow) * (CHILD_H + CHILD_GAP) +
        CHILD_GAP,
    }
  })

  // Edge geometry helper — vertical Bezier between bottom-of-from and
  // top-of-to. `depends_on` is from-depends-on-to, so we draw edges from
  // `to` (upstream layer) DOWN to `from` (downstream) so arrowheads point
  // in execution order.
  const renderEdge = (e: { fromId: string; toId: string }) => {
    const layout = positioned()
    const from = layout.nodes.find((n) => n.id === e.fromId)
    const to = layout.nodes.find((n) => n.id === e.toId)
    if (!from || !to) return null
    const upstream = to
    const downstream = from
    const isCritical =
      layout.criticalPath.has(e.fromId) && layout.criticalPath.has(e.toId)
    const x1 = upstream.x + NODE_W / 2
    const y1 = upstream.y + NODE_H
    const x2 = downstream.x + NODE_W / 2
    const y2 = downstream.y
    const cy = (y1 + y2) / 2
    const path = `M ${x1} ${y1} C ${x1} ${cy}, ${x2} ${cy}, ${x2} ${y2}`
    return (
      <path
        d={path}
        fill="none"
        stroke={isCritical ? '#f85149' : '#484f58'}
        stroke-width={isCritical ? 2.5 : 1.5}
        marker-end={isCritical ? 'url(#arrow-critical)' : 'url(#arrow)'}
      />
    )
  }

  const truncate = (s: string, max: number): string =>
    s.length > max ? s.slice(0, max - 1) + '…' : s

  return (
    <div class="flow-view deps-flow">
      <Show when={busy()}>
        <div class="overlay">loading flow…</div>
      </Show>
      <Show when={!busy() && flow()}>
        <div class="flow-controls">
          <label>
            <input
              type="checkbox"
              checked={transitive()}
              onChange={(e) => setTransitive(e.currentTarget.checked)}
            />
            transitive (full chain)
          </label>
        </div>
        <Show
          when={
            (flow()?.nodes.length ?? 0) > 1 ||
            (flow()?.edges.length ?? 0) > 0 ||
            (props.childFacets?.length ?? 0) > 0
          }
          fallback={
            <div class="empty-state">
              <p>no dependencies or children for this facet</p>
              <p class="hint">it has no `depends_on` edges in either direction</p>
            </div>
          }
        >
          <div class="flow-canvas-wrap">
            <svg
              width={svgWidth()}
              height={positioned().height + childBand().height}
              class="flow-svg"
            >
              <defs>
                <marker
                  id="arrow"
                  markerWidth="10"
                  markerHeight="10"
                  refX="9"
                  refY="3"
                  orient="auto"
                  markerUnits="strokeWidth"
                >
                  <path d="M0,0 L0,6 L9,3 z" fill="#8b949e" />
                </marker>
                <marker
                  id="arrow-critical"
                  markerWidth="10"
                  markerHeight="10"
                  refX="9"
                  refY="3"
                  orient="auto"
                  markerUnits="strokeWidth"
                >
                  <path d="M0,0 L0,6 L9,3 z" fill="#f85149" />
                </marker>
              </defs>
              {/* Dep layers, centered when the children band is wider. */}
              <g transform={`translate(${(svgWidth() - positioned().width) / 2}, 0)`}>
                <For each={positioned().edges}>{(e) => renderEdge(e)}</For>
                <For each={positioned().nodes}>
                  {(n) => {
                    const isFocal = n.layer === 0
                    const isCritical = positioned().criticalPath.has(n.id)
                    const fill = STATUS_COLORS[n.status] ?? '#30363d'
                    const stroke = isFocal
                      ? '#3fb950'
                      : isCritical
                        ? '#f85149'
                        : '#30363d'
                    const strokeWidth = isFocal ? 3 : isCritical ? 2 : 1
                    return (
                      <g
                        transform={`translate(${n.x}, ${n.y})`}
                        class="flow-node"
                        data-facet-id={n.id}
                        onClick={() => props.onNavigate?.(n.id)}
                      >
                        <rect
                          width={NODE_W}
                          height={NODE_H}
                          rx="6"
                          fill={fill}
                          stroke={stroke}
                          stroke-width={strokeWidth}
                        />
                        <text
                          x={NODE_W / 2}
                          y={NODE_H / 2 - 4}
                          text-anchor="middle"
                          fill="#ffffff"
                          font-size={isFocal ? '13' : '12'}
                          font-weight={isFocal ? '700' : '500'}
                        >
                          {truncate(n.title, 26)}
                        </text>
                        <text
                          x={NODE_W / 2}
                          y={NODE_H / 2 + 12}
                          text-anchor="middle"
                          fill="#c9d1d9"
                          font-size="10"
                        >
                          {n.status}
                        </text>
                        {/* Subtle marker: this dep node is ALSO a child of
                            the focal (dedupe rule: dep position wins). */}
                        <Show when={!isFocal && childIds().has(n.id)}>
                          <circle
                            cx={NODE_W - 10}
                            cy={10}
                            r={4.5}
                            fill={CHILD_COLOR}
                            stroke="#0d1117"
                            stroke-width="1"
                            class="flow-child-marker"
                          >
                            <title>also a child of the focal facet</title>
                          </circle>
                        </Show>
                      </g>
                    )
                  }}
                </For>
              </g>

              {/* Children band — containment group, visually distinct from
                  the dependency layering above it. */}
              <Show when={childBand().chips.length > 0}>
                <g class="flow-children-band">
                  <line
                    x1={CHILD_GAP}
                    y1={childBand().top}
                    x2={svgWidth() - CHILD_GAP}
                    y2={childBand().top}
                    stroke="#30363d"
                    stroke-dasharray="4 4"
                  />
                  <text
                    x={CHILD_GAP + 2}
                    y={childBand().top + 18}
                    fill={CHILD_COLOR}
                    font-size="10"
                    font-weight="600"
                    letter-spacing="1.5"
                    class="flow-children-label"
                  >
                    CHILDREN
                  </text>
                  <For each={childBand().chips}>
                    {(c) => (
                      <g
                        transform={`translate(${c.x}, ${c.y})`}
                        class="flow-child"
                        data-child-id={c.id}
                        onClick={() => props.onNavigate?.(c.id)}
                      >
                        <rect
                          width={CHILD_W}
                          height={CHILD_H}
                          rx={CHILD_H / 2}
                          fill="#1b1530"
                          stroke={CHILD_COLOR}
                          stroke-width="1.2"
                          stroke-dasharray="5 3"
                        />
                        <circle
                          cx={16}
                          cy={CHILD_H / 2}
                          r={4}
                          fill={STATUS_COLORS[c.status] ?? '#30363d'}
                          stroke="#0d1117"
                        />
                        <text
                          x={27}
                          y={CHILD_H / 2 + 4}
                          fill="#e2d5ff"
                          font-size="11"
                        >
                          {truncate(c.title, 21)}
                        </text>
                        <title>
                          {c.title} ({c.status})
                        </title>
                      </g>
                    )}
                  </For>
                  <Show when={childBand().overflowPos}>
                    {(pos) => (
                      <g
                        transform={`translate(${pos().x}, ${pos().y})`}
                        class="flow-child flow-child-more"
                      >
                        <rect
                          width={CHILD_W}
                          height={CHILD_H}
                          rx={CHILD_H / 2}
                          fill="none"
                          stroke="#6e7681"
                          stroke-width="1"
                          stroke-dasharray="5 3"
                        />
                        <text
                          x={CHILD_W / 2}
                          y={CHILD_H / 2 + 4}
                          text-anchor="middle"
                          fill="#8b949e"
                          font-size="11"
                        >
                          +{childBand().overflow} more
                        </text>
                      </g>
                    )}
                  </Show>
                </g>
              </Show>
            </svg>
          </div>
        </Show>
      </Show>
    </div>
  )
}
