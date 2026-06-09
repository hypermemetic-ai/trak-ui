import { Show, createMemo } from 'solid-js'
import type { ScopeStore } from '@core/scope-store'
import type { TrakConnection } from '@core/connection'
import { filterNodes } from '@core/graph'
import { createInboxStore } from '@core/inbox-store'
import { SearchBar } from './SearchBar'
import { Breadcrumb } from './Breadcrumb'
import { ViewSwitcher } from './ViewSwitcher'
import { GraphView } from './GraphView'
import { BoardView } from './BoardView'
import { ListView } from './ListView'
import { TreeView } from './TreeView'
import { TreemapView } from './TreemapView'
import { FlowView } from './FlowView'
import { InboxView } from './InboxView'
import { DetailPanel } from './DetailPanel'

export interface ScopeViewProps {
  store: ScopeStore
  conn: TrakConnection
}

export function ScopeView(props: ScopeViewProps) {
  const s = props.store

  // One inbox store per connection — created here (not inside InboxView) so
  // the pending-count badge on the view switcher is live before the inbox
  // tab is ever opened. createMemo tracks props.conn for login/logout swaps.
  const inbox = createMemo(() => createInboxStore(props.conn))

  // Aggregate match count across views — uses the same predicate as the
  // graph search highlight so the count matches what the user sees.
  const matchCount = createMemo(() => {
    const g = s.graph()
    const q = s.query()
    if (!g || !q) return 0
    return filterNodes(g, q).size
  })

  return (
    <div class="scope-view">
      <div class="scope-header">
        <SearchBar
          value={s.query()}
          onInput={s.setQuery}
          matchCount={matchCount()}
        />
        <Breadcrumb scope={s.scope()} onNavigate={s.navigateTo} />
        <ViewSwitcher
          value={s.view()}
          onChange={s.setView}
          inboxCount={inbox().pendingCount()}
        />
      </div>
      <main class="scope-main">
        <Show when={s.loading()}>
          <div class="overlay">loading…</div>
        </Show>
        <Show when={s.loadError()}>
          <div class="overlay error">{s.loadError()}</div>
        </Show>
        <Show when={s.view() === 'graph'}>
          <GraphView store={s} />
        </Show>
        <Show when={s.view() === 'board'}>
          <BoardView store={s} conn={props.conn} />
        </Show>
        <Show when={s.view() === 'list'}>
          <ListView store={s} />
        </Show>
        <Show when={s.view() === 'tree'}>
          <TreeView store={s} />
        </Show>
        <Show when={s.view() === 'treemap'}>
          <TreemapView store={s} />
        </Show>
        <Show when={s.view() === 'flow'}>
          <FlowView store={s} conn={props.conn} />
        </Show>
        <Show when={s.view() === 'inbox'}>
          <InboxView inbox={inbox()} onNavigate={s.setFocused} />
        </Show>
      </main>
      <Show when={s.focused()}>
        {(id) => (
          <DetailPanel
            facetId={id()}
            conn={props.conn}
            onClose={() => s.setFocused(null)}
            onNavigate={s.setFocused}
          />
        )}
      </Show>
    </div>
  )
}
