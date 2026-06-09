import { For, createMemo, Show } from 'solid-js'
import type { ScopeStore } from '@core/scope-store'
import type { GraphNode } from '@core/graph'

// Conventional ordering for known statuses. Statuses present in the data but
// missing from this list are appended in alphabetical order.
const KNOWN_ORDER = [
  'open',
  'in_progress',
  'blocked',
  'done',
  'active',
  'decided',
  'epic',
] as const

// Statuses considered "container-ish" — these typically describe a parent
// facet that holds work rather than a discrete task. We render their cards
// with a dashed border to set them apart visually.
const CONTAINER_STATUSES: ReadonlySet<string> = new Set(['active', 'epic'])

export interface BoardViewProps {
  store: ScopeStore
}

export function BoardView(props: BoardViewProps) {
  const grouped = createMemo<Record<string, GraphNode[]>>(() => {
    const g = props.store.graph()
    const by: Record<string, GraphNode[]> = {}
    if (!g) return by
    const q = props.store.query().toLowerCase()
    const filter = (n: GraphNode): boolean =>
      !q || n.title.toLowerCase().includes(q)

    for (const n of g.nodes) {
      if (!filter(n)) continue
      const bucket = by[n.status] ?? []
      bucket.push(n)
      by[n.status] = bucket
    }
    return by
  })

  // Columns are derived from the actual statuses present in the data: known
  // statuses first (in conventional order, only those present), then any
  // extras alphabetically. No more "OTHER" junk drawer.
  const columns = createMemo<string[]>(() => {
    const by = grouped()
    const present = new Set(Object.keys(by))
    const ordered: string[] = []
    for (const k of KNOWN_ORDER) if (present.has(k)) ordered.push(k)
    const extras = [...present].filter((s) => !KNOWN_ORDER.includes(s as typeof KNOWN_ORDER[number])).sort()
    return [...ordered, ...extras]
  })

  // One click idiom: click = select (detail panel), double-click = drill.
  const onCardClick = (node: GraphNode): void => {
    props.store.setSelected(node.id)
  }

  const onCardDoubleClick = (node: GraphNode): void => {
    if (node.childCount > 0) props.store.drill(node.id, node.title)
  }

  return (
    <div class="board-view">
      <For each={columns()}>
        {(col) => (
          <div class={`board-col board-col-${col}`}>
            <header>
              <span class="col-name">{col}</span>
              <span class="col-count">{grouped()[col]?.length ?? 0}</span>
            </header>
            <div class="cards">
              <For each={grouped()[col]}>
                {(node) => (
                  <div
                    class={`board-card ${
                      CONTAINER_STATUSES.has(node.status) || node.childCount > 0
                        ? 'is-container'
                        : ''
                    }`}
                    onClick={() => onCardClick(node)}
                    onDblClick={() => onCardDoubleClick(node)}
                  >
                    <div class="card-title">{node.title}</div>
                    <div class="card-meta">
                      <Show when={node.childCount > 0}>
                        <span class="children">⛛ {node.childCount}</span>
                      </Show>
                    </div>
                  </div>
                )}
              </For>
            </div>
          </div>
        )}
      </For>
    </div>
  )
}
