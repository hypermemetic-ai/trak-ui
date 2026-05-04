import { For, Show } from 'solid-js'
import type { ScopeFrame } from '@core/scope-store'

export interface BreadcrumbProps {
  scope: ScopeFrame[]
  onNavigate: (idx: number) => void
}

export function Breadcrumb(props: BreadcrumbProps) {
  return (
    <nav class="breadcrumb">
      <For each={props.scope}>
        {(frame, idx) => (
          <>
            <Show when={idx() > 0}>
              <span class="sep">/</span>
            </Show>
            <button
              type="button"
              class="crumb"
              disabled={idx() === props.scope.length - 1}
              onClick={() => props.onNavigate(idx())}
            >
              {frame.title.length > 30
                ? frame.title.slice(0, 29) + '…'
                : frame.title}
            </button>
          </>
        )}
      </For>
    </nav>
  )
}
