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

  // One click idiom (nav-consolidation): single click on ANY node = select
  // (detail panel) — containers included, so epic bodies are readable from
  // the graph. Drill (re-scoping) is the explicit, rarer gesture: double
  // click, breadcrumb, or the detail panel's "scope here". A null id comes
  // from a stage click — clear the selection.
  const handleNodeClick = (id: string | null): void => {
    props.store.setSelected(id)
  }

  const handleNodeDoubleClick = (id: string): void => {
    const node = props.store.graph()?.byId.get(id)
    if (node && node.childCount > 0) {
      props.store.drill(id, node.title)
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
          focused={props.store.selected}
          bundlingEnabled={bundlingEnabled}
          layout={props.store.layout}
          onFocus={handleNodeClick}
          onDrill={handleNodeDoubleClick}
          onController={(c) => (controllerRef = c)}
        />
      </Show>
    </div>
  )
}
