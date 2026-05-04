import { For } from 'solid-js'
import type { ViewKind } from '@core/scope-store'

const VIEWS: Array<{ kind: ViewKind; label: string; icon: string }> = [
  { kind: 'graph', label: 'graph', icon: '◉' },
  { kind: 'board', label: 'board', icon: '▤' },
  { kind: 'list', label: 'list', icon: '☰' },
  { kind: 'tree', label: 'tree', icon: '⛛' },
  { kind: 'treemap', label: 'treemap', icon: '▦' },
  { kind: 'flow', label: 'flow', icon: '⇄' },
]

export interface ViewSwitcherProps {
  value: ViewKind
  onChange: (v: ViewKind) => void
}

export function ViewSwitcher(props: ViewSwitcherProps) {
  return (
    <div class="view-switcher" role="tablist">
      <For each={VIEWS}>
        {(v) => (
          <button
            type="button"
            class={`view-tab ${props.value === v.kind ? 'active' : ''}`}
            onClick={() => props.onChange(v.kind)}
          >
            <span class="icon">{v.icon}</span> {v.label}
          </button>
        )}
      </For>
    </div>
  )
}
