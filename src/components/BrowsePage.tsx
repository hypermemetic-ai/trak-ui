// Browse — the second destination (the first is the inbox). ScopeView
// reborn: ancestry breadcrumb + scoped search + a small lens menu in the
// header; the lens content on the left; the detail panel on the right.
//
// Lenses are secondary visualizations of the same scope (outline is the
// default; graph / board / map are one menu entry each) — they are NOT
// co-equal top-level tabs anymore.

import { Show, For, createMemo } from 'solid-js'
import type { ScopeStore, LensKind } from '@core/scope-store'
import type { TrakConnection } from '@core/connection'
import { filterNodes } from '@core/graph'
import { SearchBar } from './SearchBar'
import { Breadcrumb } from './Breadcrumb'
import { OutlineView } from './OutlineView'
import { GraphView } from './GraphView'
import { BoardView } from './BoardView'
import { TreemapView } from './TreemapView'
import { DetailPanel } from './DetailPanel'

const LENSES: Array<{ kind: LensKind; label: string }> = [
  { kind: 'outline', label: 'outline' },
  { kind: 'graph', label: 'graph' },
  { kind: 'board', label: 'board' },
  { kind: 'map', label: 'map' },
]

export interface BrowsePageProps {
  store: ScopeStore
  conn: TrakConnection
}

export function BrowsePage(props: BrowsePageProps) {
  const s = props.store

  // Aggregate match count across lenses — uses the same predicate as the
  // graph search highlight so the count matches what the user sees.
  const matchCount = createMemo(() => {
    const g = s.graph()
    const q = s.query()
    if (!g || !q) return 0
    return filterNodes(g, q).size
  })

  return (
    <div class="scope-view browse-page">
      <div class="scope-header">
        <Breadcrumb scope={s.scope()} onNavigate={s.navigateTo} />
        <SearchBar value={s.query()} onInput={s.setQuery} matchCount={matchCount()} />
        <div class="lens-menu" role="tablist">
          <span class="lens-label">lens:</span>
          <For each={LENSES}>
            {(l) => (
              <button
                type="button"
                class={`lens-tab ${s.lens() === l.kind ? 'active' : ''}`}
                onClick={() => s.setLens(l.kind)}
              >
                {l.label}
              </button>
            )}
          </For>
        </div>
      </div>
      <main class="scope-main">
        <Show when={s.loading()}>
          <div class="overlay">loading…</div>
        </Show>
        <Show when={s.loadError()}>
          <div class="overlay error">{s.loadError()}</div>
        </Show>
        <Show when={s.lens() === 'outline'}>
          <OutlineView store={s} />
        </Show>
        <Show when={s.lens() === 'graph'}>
          <GraphView store={s} />
        </Show>
        <Show when={s.lens() === 'board'}>
          <BoardView store={s} />
        </Show>
        <Show when={s.lens() === 'map'}>
          <TreemapView store={s} />
        </Show>
      </main>
      <Show when={s.selected()}>
        {(id) => (
          <DetailPanel
            facetId={id()}
            conn={props.conn}
            tab={s.detailTab()}
            onTabChange={s.setDetailTab}
            resolveChain={s.resolveChain}
            onClose={() => s.setSelected(null)}
            onNavigate={s.setSelected}
            onScopeTo={(fid) => s.goBrowse(fid)}
          />
        )}
      </Show>
    </div>
  )
}
