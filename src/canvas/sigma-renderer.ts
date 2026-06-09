// Sigma.js v3 + graphology renderer for the trak graph.
//
// Layout pipeline (replaces forceAtlas2):
//  1. Buchheim O(n) tidy tree layout for the containment forest
//     (core/tree-layout.ts). Sigma renders the containment edges as plain
//     lines, which makes the hierarchy directly visible.
//  2. Hierarchical edge bundling (Holten 2006) for cross-tree edges
//     (core/edge-bundling.ts). The resulting B-spline polylines are drawn
//     by a Canvas 2D overlay (canvas/bundle-overlay.ts). Sigma is told to
//     hide its own copy of those edges via the edgeReducer, so they aren't
//     double-drawn as straight lines.
//
// The overlay re-projects bundle points using sigma.graphToViewport on
// every afterRender so it stays glued to the camera through pan/zoom.

import { MultiGraph } from 'graphology'
import Sigma from 'sigma'
import type { GraphData } from '../core/graph'
import {
  applyLayout,
  type LayoutKind,
  type LayoutParams,
} from '../core/layouts'
import { bundleEdges, type BundledEdge } from '../core/edge-bundling'
import {
  mountOverlay,
  defaultOverlayTheme,
  type OverlayController,
  type OverlayTheme,
} from './bundle-overlay'

// ─── Theme ────────────────────────────────────────────────────────────────

export interface SigmaTheme {
  bg: string
  nodeDefault: string
  edgeColors: Record<string, string>
  statusColors: Record<string, string>
  highlightColor: string
  focusedColor: string
  dimNodeColor: string
  dimEdgeColor: string
  text: string
}

export const defaultSigmaTheme: SigmaTheme = {
  bg: '#0d1117',
  nodeDefault: '#30363d',
  edgeColors: {
    depends_on: '#cf222e',
    blocks: '#fb8500',
    relates_to: '#3b82f6',
    contains: '#484f58',
    duplicates: '#a371f7',
  },
  statusColors: {
    open: '#6e7681',
    in_progress: '#bf8700',
    done: '#1a7f37',
    blocked: '#cf222e',
    active: '#1a7f37',
    epic: '#a371f7',
  },
  highlightColor: '#f0c674',
  focusedColor: '#3fb950',
  dimNodeColor: '#1f242c',
  dimEdgeColor: '#21262d',
  text: '#c9d1d9',
}

// ─── Public controller ────────────────────────────────────────────────────

export interface SigmaController {
  setHighlight(ids: Set<string>): void
  setFocused(id: string | null): void
  setData(data: GraphData): void
  /** Toggle bundled-edge rendering. False renders nothing in the overlay. */
  setBundlingEnabled(enabled: boolean): void
  /** Switch the layout algorithm. Recomputes positions and rebuilds Sigma. */
  setLayout(kind: LayoutKind): void
  /** Reset the camera to fit the whole graph (animated). */
  fitToView(): void
  destroy(): void
}

export interface SigmaCallbacks {
  onClickNode?: (id: string) => void
  onClickStage?: () => void
  /** Double-click on a node. Sigma's default double-click zoom is
   *  suppressed when this fires. */
  onDoubleClickNode?: (id: string) => void
}

// ─── Node / edge attribute shapes (used internally) ───────────────────────

interface TrakNodeAttrs {
  label: string
  size: number
  color: string
  originalColor: string
  status: string
  x: number
  y: number
}

interface TrakEdgeAttrs {
  type: string
  color: string
  originalColor: string
  kind: string
  size: number
}

// ─── mountSigma ───────────────────────────────────────────────────────────

export function mountSigma(
  container: HTMLElement,
  data: GraphData,
  theme: SigmaTheme,
  callbacks: SigmaCallbacks,
): SigmaController {
  // State that the reducers close over. Mutating these and then calling
  // sigma.refresh() is the v3-idiomatic way to re-render with new highlight
  // or focus without rebuilding node attributes.
  const state: {
    highlighted: Set<string>
    focused: string | null
    hovered: string | null
    bundlingEnabled: boolean
    layoutKind: LayoutKind
    layoutParams: LayoutParams
  } = {
    highlighted: new Set<string>(),
    focused: null,
    hovered: null,
    bundlingEnabled: true,
    // Default radial → matches GraphView's signal default. Constellation
    // layout (single ring around origin) is the right reading for ~14–18
    // direct children at the current scope.
    layoutKind: 'radial',
    layoutParams: {
      tree: {
        siblingDistance: 600,
        levelDistance: 8000,
        subtreeDistance: 2000,
      },
      radial: {
        rootRadius: 0,
        // 800 → ~2000 ring radius for 18 nodes; gives every label breathing
        // room without forcing the user to zoom out to read the perimeter.
        ringSpacing: 800,
      },
      force: {
        iterations: 200,
        gravity: 1,
      },
    },
  }

  const overlayTheme: OverlayTheme = {
    ...defaultOverlayTheme,
    edgeColors: { ...defaultOverlayTheme.edgeColors, ...theme.edgeColors },
  }

  // Layout first (mutates data.nodes x/y), then build the graphology graph
  // from the now-positioned nodes. Layout kind comes from state.layoutKind.
  applyLayout(state.layoutKind, data, state.layoutParams)

  // Debug — verify the layout produced spread-out positions and report
  // how many non-containment edges are in scope to be bundled.
  logLayoutDebug(data)

  let graph = buildGraph(data, theme)

  let bundles: BundledEdge[] = state.bundlingEnabled
    ? bundleEdges(data, { beta: 0.85, segments: 20 })
    : []
  // Index of bundled edges keyed by `${fromId}|${kind}|${toId}` so the
  // edgeReducer can hide their straight-line counterparts in Sigma.
  let bundledKeys = buildBundledKeySet(bundles)
  // eslint-disable-next-line no-console
  console.log('[trak/bundle] non-containment edges:',
    data.edges.filter((e) => e.kind !== 'contains').length,
    'bundled:', bundles.length)

  let sigma = createSigma(
    container,
    graph,
    theme,
    state,
    () => bundledKeys,
    callbacks,
  )

  // Expose the renderer on window so Playwright (or a devtools console) can
  // drive the camera directly. Cheap to leave in production — it's just one
  // global reference, no code path depends on it.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(window as any).__sigma = sigma

  // Mount the Canvas 2D overlay. Its zIndex sits above Sigma's WebGL canvas
  // (z=0) so bundles draw on top, but we set pointer-events: none in the
  // overlay so it never steals interaction.
  const overlay: OverlayController = mountOverlay(container, overlayTheme)
  overlay.setProject((p) => sigma.graphToViewport(p))
  overlay.setBundles(bundles)

  // Sync overlay every Sigma frame. afterRender fires after both pan/zoom
  // and explicit refreshes, so this catches all camera updates without
  // having to wire up Camera events directly.
  const onAfterRender = (): void => overlay.redraw()
  sigma.on('afterRender', onAfterRender)
  // Redraw once to cover the case where afterRender fires before our
  // listener is attached (initial mount).
  overlay.redraw()

  // Wire interaction events. Sigma owns pan / zoom natively.
  // Hover surfaces labels for nodes that label-culling has hidden — see
  // nodeReducer for the forceLabel handling.
  const wireInteraction = (s: Sigma<TrakNodeAttrs, TrakEdgeAttrs>): void => {
    s.on('clickNode', (e) => callbacks.onClickNode?.(e.node))
    s.on('clickStage', () => callbacks.onClickStage?.())
    s.on('doubleClickNode', (e) => {
      if (!callbacks.onDoubleClickNode) return
      // Suppress Sigma's built-in double-click zoom — double-click means
      // "drill" in trak, not "zoom in".
      e.preventSigmaDefault()
      callbacks.onDoubleClickNode(e.node)
    })
    s.on('enterNode', (e) => {
      state.hovered = e.node
      container.style.cursor = 'pointer'
      s.refresh({ skipIndexation: true })
    })
    s.on('leaveNode', () => {
      state.hovered = null
      container.style.cursor = 'default'
      s.refresh({ skipIndexation: true })
    })
  }
  wireInteraction(sigma)

  return {
    setHighlight(ids: Set<string>): void {
      state.highlighted = ids
      sigma.refresh()
      overlay.setHighlight(ids)
    },
    setFocused(id: string | null): void {
      state.focused = id
      sigma.refresh()
    },
    setBundlingEnabled(enabled: boolean): void {
      state.bundlingEnabled = enabled
      bundles = enabled ? bundleEdges(data, { beta: 0.85, segments: 20 }) : []
      bundledKeys = buildBundledKeySet(bundles)
      overlay.setBundles(bundles)
      sigma.refresh() // edgeReducer reads bundledKeys, so refresh to re-evaluate
    },
    setData(newData: GraphData): void {
      // Drop the old Sigma + overlay and rebuild. Cheaper to recreate than
      // to diff attributes for a 700-node swap.
      sigma.off('afterRender', onAfterRender)
      sigma.kill()
      data = newData

      applyLayout(state.layoutKind, newData, state.layoutParams)
      logLayoutDebug(newData)
      graph = buildGraph(newData, theme)

      bundles = state.bundlingEnabled
        ? bundleEdges(newData, { beta: 0.85, segments: 20 })
        : []
      bundledKeys = buildBundledKeySet(bundles)
      // eslint-disable-next-line no-console
      console.log('[trak/bundle] non-containment edges:',
        newData.edges.filter((e) => e.kind !== 'contains').length,
        'bundled:', bundles.length)

      sigma = createSigma(
        container,
        graph,
        theme,
        state,
        () => bundledKeys,
        callbacks,
      )
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(window as any).__sigma = sigma
      overlay.setProject((p) => sigma.graphToViewport(p))
      overlay.setBundles(bundles)
      sigma.on('afterRender', onAfterRender)
      wireInteraction(sigma)
      sigma.refresh()
      overlay.redraw()
    },
    setLayout(kind: LayoutKind): void {
      if (state.layoutKind === kind) return
      state.layoutKind = kind

      // Re-run layout on existing data + rebuild Sigma. Same teardown
      // pattern as setData, just keeping the data reference identical.
      sigma.off('afterRender', onAfterRender)
      sigma.kill()

      applyLayout(state.layoutKind, data, state.layoutParams)
      logLayoutDebug(data)
      graph = buildGraph(data, theme)

      bundles = state.bundlingEnabled
        ? bundleEdges(data, { beta: 0.85, segments: 20 })
        : []
      bundledKeys = buildBundledKeySet(bundles)

      sigma = createSigma(
        container,
        graph,
        theme,
        state,
        () => bundledKeys,
        callbacks,
      )
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(window as any).__sigma = sigma
      overlay.setProject((p) => sigma.graphToViewport(p))
      overlay.setBundles(bundles)
      sigma.on('afterRender', onAfterRender)
      wireInteraction(sigma)
      sigma.refresh()
      overlay.redraw()
    },
    fitToView(): void {
      // animatedReset returns the camera to its initial state (the framing
      // Sigma computes when it mounts, which fits the whole graph). 300ms
      // matches the bundle overlay's existing motion budget.
      const camera = sigma.getCamera()
      camera.animatedReset({ duration: 300 })
    },
    destroy(): void {
      sigma.off('afterRender', onAfterRender)
      sigma.kill()
      overlay.destroy()
      // Clear the test/devtools global if it still points at this instance —
      // a remount (e.g. lens switch back to graph) re-registers it, and tests
      // wait on its truthiness to detect the fresh Sigma.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if ((window as any).__sigma === sigma) (window as any).__sigma = undefined
    },
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────

function createSigma(
  container: HTMLElement,
  graph: MultiGraph<TrakNodeAttrs, TrakEdgeAttrs>,
  theme: SigmaTheme,
  state: {
    highlighted: Set<string>
    focused: string | null
    hovered: string | null
    bundlingEnabled: boolean
  },
  getBundledKeys: () => Set<string>,
  callbacks: SigmaCallbacks,
): Sigma<TrakNodeAttrs, TrakEdgeAttrs> {
  return new Sigma<TrakNodeAttrs, TrakEdgeAttrs>(graph, container, {
    renderLabels: true,
    labelColor: { color: theme.text },
    labelSize: 16,
    labelWeight: '600',
    // Constellation rendering: ~14–18 nodes per scope. We rely on the
    // nodeReducer below to set forceLabel: true on every visible node,
    // which bypasses Sigma's grid culling and threshold entirely. The
    // density/cellSize/threshold values still need to be sane (not 0,
    // which makes Sigma's getIndex produce NaN), so leave them generous
    // but not extreme.
    labelDensity: 1,
    labelGridCellSize: 200,
    labelRenderedSizeThreshold: 0,
    defaultNodeColor: theme.nodeDefault,
    defaultEdgeColor: theme.edgeColors.contains ?? '#484f58',
    minCameraRatio: 0.05,
    maxCameraRatio: 10,
    // Wheel zoom step. Default is 1.7 — every tick moved the user a long
    // way. 1.3 gives a much gentler approach.
    zoomingRatio: 1.3,
    zIndex: true,

    nodeReducer: (node, attrs) => {
      const res: Partial<TrakNodeAttrs> & {
        highlighted?: boolean
        zIndex?: number
        forceLabel?: boolean
      } = {
        ...attrs,
        // Constellation default: every node label is forced. With ~14–18
        // nodes at the current scope there's no overlap concern and the
        // user gets a fully-readable graph at any zoom.
        forceLabel: true,
      }
      const isFocused = state.focused === node
      const isHovered = state.hovered === node
      const hasHighlight = state.highlighted.size > 0
      const isHit = state.highlighted.has(node)

      if (isFocused) {
        res.color = theme.focusedColor
        res.size = (attrs.size ?? 5) * 1.8
        res.zIndex = 2
        res.highlighted = true
      } else if (hasHighlight && isHit) {
        res.color = theme.highlightColor
        res.size = (attrs.size ?? 5) * 1.4
        res.zIndex = 1
      } else if (hasHighlight && !isHit) {
        res.color = theme.dimNodeColor
        res.label = ''
        res.zIndex = 0
        // Search miss: explicitly drop the label so dimmed nodes don't
        // shout their titles.
        res.forceLabel = false
      } else if (isHovered) {
        res.size = (attrs.size ?? 5) * 1.4
        res.zIndex = 10
      }
      return res
    },

    edgeReducer: (edge, attrs) => {
      const res: Partial<TrakEdgeAttrs> & { hidden?: boolean; zIndex?: number } = {
        ...attrs,
      }

      // Hide every edge whose bundled twin is being drawn by the overlay.
      // Containment edges fall through and stay visible as the tree backbone.
      if (state.bundlingEnabled && attrs.kind !== 'contains') {
        const ext = graph.extremities(edge)
        const a = ext[0]
        const b = ext[1]
        if (a !== undefined && b !== undefined) {
          const key = `${a}|${attrs.kind}|${b}`
          if (getBundledKeys().has(key)) {
            res.hidden = true
            return res
          }
        }
      }

      const hasHighlight = state.highlighted.size > 0
      if (!hasHighlight) return res

      const ext = graph.extremities(edge)
      const a = ext[0]
      const b = ext[1]
      if (
        (a !== undefined && state.highlighted.has(a)) ||
        (b !== undefined && state.highlighted.has(b))
      ) {
        return res
      }
      res.color = theme.dimEdgeColor
      res.zIndex = 0
      return res
    },
  })
}

function buildGraph(
  data: GraphData,
  theme: SigmaTheme,
): MultiGraph<TrakNodeAttrs, TrakEdgeAttrs> {
  const graph = new MultiGraph<TrakNodeAttrs, TrakEdgeAttrs>()

  // Nodes: x/y come from the layout pass earlier in mountSigma.
  // Constellation rendering: every node is a sizeable disk (default 30) so
  // the 14–18 nodes at the current scope feel like anchors, not dots. Root
  // facets and high-childCount facets get a small bump for hierarchy hint.
  for (const node of data.nodes) {
    const color = theme.statusColors[node.status] ?? theme.nodeDefault
    const isRoot = node.parentId === null
    const baseSize = isRoot ? 34 : 28
    const size = Math.max(
      baseSize,
      Math.min(48, baseSize + Math.log2((node.childCount ?? 0) + 1) * 2.5),
    )
    graph.addNode(node.id, {
      label: node.title.length > 40 ? node.title.slice(0, 39) + '…' : node.title,
      size,
      color,
      originalColor: color,
      status: node.status,
      x: node.x || 0,
      y: node.y || 0,
    })
  }

  // Edges: dedupe (kind, from, to). MultiGraph allows parallel edges of
  // different kinds between the same pair; we still drop exact duplicates.
  // The edgeReducer hides non-containment edges that the overlay handles.
  const seen = new Set<string>()
  for (const edge of data.edges) {
    const key = `${edge.fromId}|${edge.kind}|${edge.toId}`
    if (seen.has(key)) continue
    seen.add(key)
    if (!graph.hasNode(edge.fromId) || !graph.hasNode(edge.toId)) continue
    const color = theme.edgeColors[edge.kind] ?? theme.edgeColors.contains ?? '#484f58'
    try {
      graph.addEdge(edge.fromId, edge.toId, {
        type: edge.kind === 'contains' ? 'line' : 'arrow',
        color,
        originalColor: color,
        kind: edge.kind,
        // Bumped 1→2 for containment, 1.5→2.5 for links. Larger nodes need
        // beefier edges to not look like spider-thin tethers.
        size: edge.kind === 'contains' ? 2 : 2.5,
      })
    } catch {
      // Self-loop or other graphology rejection — non-fatal.
    }
  }

  return graph
}

function buildBundledKeySet(bundles: BundledEdge[]): Set<string> {
  const out = new Set<string>()
  for (const b of bundles) out.add(`${b.fromId}|${b.kind}|${b.toId}`)
  return out
}

function logLayoutDebug(data: GraphData): void {
  if (data.nodes.length === 0) return
  const xs = data.nodes.map((n) => n.x)
  const ys = data.nodes.map((n) => n.y)
  const ySet = new Set(ys.map((y) => Math.round(y)))
  // eslint-disable-next-line no-console
  console.log('[trak/layout] nodes:', data.nodes.length,
    'x range:', Math.min(...xs).toFixed(1), '→', Math.max(...xs).toFixed(1),
    'y range:', Math.min(...ys).toFixed(1), '→', Math.max(...ys).toFixed(1),
    'unique y values:', ySet.size)
}
