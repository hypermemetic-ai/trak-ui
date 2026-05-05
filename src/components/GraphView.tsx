import { batch, createSignal, createMemo, Show } from 'solid-js'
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
  // Layout is owned by ScopeStore (URL-3) so the chosen layout participates
  // in URL sync without prop-piping. GraphView reads/writes through the
  // store; the local picker just calls setLayout.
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
  //
  // Wrap setFocal + drill (or setFocused) in batch so the store -> URL effect
  // fires ONCE per click. Without batch, setFocal would replaceState first
  // and drill would pushState second, polluting the prior history entry with
  // an intermediate (focal=target) state and losing the user's prior focal
  // on browser-back (URL-3 drill-from-search semantics).
  const handleNodeClick = (id: string | null): void => {
    if (id === null) {
      props.store.setFocused(null)
      return
    }
    const g = props.store.graph()
    if (!g) return
    const node = g.byId.get(id)
    if (!node) return
    batch(() => {
      props.store.setFocal(id)
      if (node.childCount > 0) {
        props.store.drill(id, node.title)
      } else {
        props.store.setFocused(id)
      }
    })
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
        value={props.store.layout()}
        onChange={(e) => props.store.setLayout(e.currentTarget.value as LayoutKind)}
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
          layout={props.store.layout}
          onFocus={handleNodeClick}
          onController={(c) => (controllerRef = c)}
        />
      </Show>
    </div>
  )
}
