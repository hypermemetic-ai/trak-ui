import { Show, For, createSignal, createMemo, createEffect } from 'solid-js'
import type { ScopeStore } from '@core/scope-store'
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

// Layout constants — chosen so labels stay readable at default zoom and
// chains of ~5 layers x ~6 siblings fit on a 1280px viewport without
// horizontal scroll. Bigger graphs scroll within .flow-canvas-wrap.
const NODE_W = 200
const NODE_H = 50
const LAYER_GAP = 100
const SIBLING_GAP = 30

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

export interface FlowViewProps {
  store: ScopeStore
  conn: TrakConnection
}

export function FlowView(props: FlowViewProps) {
  const [flow, setFlow] = createSignal<FlowGraph | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [transitive, setTransitive] = createSignal(true)

  // Reload whenever the focal id or transitive toggle changes. Loading is
  // async — show an overlay while it happens.
  createEffect(() => {
    const focalId = props.store.focal()
    if (!focalId) {
      setFlow(null)
      return
    }
    const wantTransitive = transitive()
    setLoading(true)
    void (async () => {
      try {
        const f = await loadFlow(props.conn, focalId, {
          transitive: wantTransitive,
        })
        setFlow(f)
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[trak/flow] load failed', err)
      } finally {
        setLoading(false)
      }
    })()
  })

  // Compute per-layer positions. Layers are sorted top-to-bottom from
  // most-upstream (most negative) to most-downstream (most positive).
  // Within a layer, siblings sort alphabetically and are centered as a
  // group horizontally so the focal stays visually centered.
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

  // Edge geometry helper — vertical Bezier between bottom-of-from and
  // top-of-to. Direction in the visual graph is upstream → downstream
  // (top → bottom), but `depends_on` is from-depends-on-to. So we draw
  // edges from `to` (upstream layer, smaller layer number) DOWN to
  // `from` (downstream, larger layer number) so arrowheads point in
  // execution order.
  const renderEdge = (e: { fromId: string; toId: string }) => {
    const layout = positioned()
    const from = layout.nodes.find((n) => n.id === e.fromId)
    const to = layout.nodes.find((n) => n.id === e.toId)
    if (!from || !to) return null
    // Visual: arrow from upstream to downstream. Upstream = smaller layer
    // = higher up. e.toId is the upstream side of `depends_on`.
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
    <div class="flow-view">
      <Show when={!props.store.focal()}>
        <div class="empty-state">
          <p>pick a facet to see its dependency flow</p>
          <p class="hint">
            click any node in the graph, list, board, or tree views — then
            switch back here
          </p>
        </div>
      </Show>
      <Show when={props.store.focal() && loading()}>
        <div class="overlay">loading flow…</div>
      </Show>
      <Show when={props.store.focal() && !loading() && flow()}>
        <div class="flow-controls">
          <label>
            <input
              type="checkbox"
              checked={transitive()}
              onChange={(e) => setTransitive(e.currentTarget.checked)}
            />
            transitive (full chain)
          </label>
          <button type="button" onClick={() => props.store.setFocal(null)}>
            clear focal
          </button>
        </div>
        <Show
          when={(flow()?.nodes.length ?? 0) > 0}
          fallback={
            <div class="empty-state">
              <p>no dependencies for this facet</p>
              <p class="hint">it has no `depends_on` edges in either direction</p>
            </div>
          }
        >
          <div class="flow-canvas-wrap">
            <svg
              width={positioned().width}
              height={positioned().height}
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
                      onClick={() => {
                        // Re-focus the flow on this node. Also drives any
                        // detail panel that listens to focused state.
                        props.store.setFocal(n.id)
                        props.store.setFocused(n.id)
                      }}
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
                    </g>
                  )
                }}
              </For>
            </svg>
          </div>
        </Show>
      </Show>
    </div>
  )
}
