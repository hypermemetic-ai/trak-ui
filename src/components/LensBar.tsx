// TE-16: the lens chip row + fade/hide filter-mode toggle — one shared
// piece of chrome for every DAG/inbox surface. State lives in core/lens.ts
// module singletons (session-persistent, never the URL), so the canvas,
// the dossier and the inbox always agree.

import { For, Show } from 'solid-js'
import {
  DAG_LENSES,
  dagLens,
  toggleLens,
  filterMode,
  setFilterMode,
  type DagLensId,
} from '@core/lens'

export function LensBar(props: {
  /** Restrict the chips (e.g. the inbox queue is pending-only — active /
   *  done rows can't exist there by construction). Default: all five. */
  lenses?: readonly DagLensId[]
  /** Show the fade|hide mode toggle (DAG surfaces; the inbox always
   *  hides rows — fading a list row means nothing). */
  withMode?: boolean
}) {
  const shown = () =>
    DAG_LENSES.filter((l) => !props.lenses || props.lenses.includes(l.id))
  return (
    <div class="lens-bar" role="group" aria-label="quick lenses">
      <span class="lens-bar-label">lens</span>
      <For each={shown()}>
        {(l) => (
          <button
            type="button"
            class={`lens-chip ${dagLens() === l.id ? 'on' : ''}`}
            data-lens={l.id}
            aria-pressed={dagLens() === l.id}
            title={`${l.blurb} — click again to clear`}
            onClick={() => toggleLens(l.id)}
          >
            <span class="lens-glyph" aria-hidden="true">
              {l.glyph}
            </span>
            {l.label}
          </button>
        )}
      </For>
      <Show when={props.withMode}>
        <div
          class="filter-mode-toggle"
          role="group"
          aria-label="filtered nodes: fade or hide"
          title="what happens to filtered-out nodes"
        >
          <button
            type="button"
            data-filter-mode="fade"
            class={filterMode() === 'fade' ? 'on' : ''}
            aria-pressed={filterMode() === 'fade'}
            title="filtered-out nodes stay in the layout, dimmed"
            onClick={() => setFilterMode('fade')}
          >
            fade
          </button>
          <button
            type="button"
            data-filter-mode="hide"
            class={filterMode() === 'hide' ? 'on' : ''}
            aria-pressed={filterMode() === 'hide'}
            title="filtered-out nodes leave the layout — the DAG shrinks; chains through them render as dashed elided edges"
            onClick={() => setFilterMode('hide')}
          >
            hide
          </button>
        </div>
      </Show>
    </div>
  )
}
