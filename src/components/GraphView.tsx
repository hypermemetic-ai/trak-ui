import { createSignal, createMemo, Show } from 'solid-js'
import type { ScopeStore } from '@core/scope-store'
import { filterNodes } from '@core/graph'
import type { LayoutKind } from '@core/layouts'
import type { SigmaController } from '@canvas/sigma-renderer'
import { SigmaCanvas } from './SigmaCanvas'

export interface GraphViewProps {
  store: ScopeStore
}

export function GraphView(props: GraphViewProps) {
  const [bundlingEnabled, setBundlingEnabled] = createSignal(true)
  // Default to radial: with ~14–18 nodes per scope (see scope-store maxDepth),
  // a single ring around the origin reads as a "constellation at the current
  // scope" and keeps every label legible.
  const [layout, setLayout] = createSignal<LayoutKind>('radial')
  let controllerRef: SigmaController | null = null

  const highlighted = createMemo(() => {
    const g = props.store.graph()
    const q = props.store.query()
    if (!g || !q) return new Set<string>()
    return filterNodes(g, q)
  })

  // Click a node: if it has children, drill in; else open the detail panel.
  // Always set focal so the flow view picks up the most recently clicked
  // node when the user switches to it. A null id comes from a stage click
  // — clear focus without changing scope or focal.
  const handleNodeClick = (id: string | null): void => {
    if (id === null) {
      props.store.setFocused(null)
      return
    }
    const g = props.store.graph()
    if (!g) return
    const node = g.byId.get(id)
    if (!node) return
    props.store.setFocal(id)
    if (node.childCount > 0) {
      props.store.drill(id, node.title)
    } else {
      props.store.setFocused(id)
    }
  }

  return (
    <div class="graph-canvas-wrap">
      <button
        type="button"
        class="overlay bundle-toggle"
        onClick={() => setBundlingEnabled((v) => !v)}
        title="Toggle hierarchical edge bundling"
      >
        {bundlingEnabled() ? 'bundles: on' : 'bundles: off'}
      </button>
      <button
        type="button"
        class="overlay fit-view"
        onClick={() => controllerRef?.fitToView()}
        title="Reset camera to fit the graph"
      >
        fit
      </button>
      <select
        class="overlay layout-picker"
        value={layout()}
        onChange={(e) => setLayout(e.currentTarget.value as LayoutKind)}
        title="Layout algorithm"
      >
        <option value="tree">tree</option>
        <option value="radial">radial</option>
        <option value="force">force</option>
      </select>
      <Show when={props.store.graph()}>
        <SigmaCanvas
          graph={props.store.graph}
          highlighted={highlighted}
          focused={props.store.focused}
          bundlingEnabled={bundlingEnabled}
          layout={layout}
          onFocus={handleNodeClick}
          onController={(c) => (controllerRef = c)}
        />
      </Show>
    </div>
  )
}
