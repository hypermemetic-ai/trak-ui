import { For, createSignal, createMemo } from 'solid-js'
import type { ScopeStore } from '@core/scope-store'
import type { GraphNode } from '@core/graph'

type SortKey = 'title' | 'status' | 'children' | 'edges'

export interface ListViewProps {
  store: ScopeStore
}

export function ListView(props: ListViewProps) {
  const [sort, setSort] = createSignal<SortKey>('title')
  const [asc, setAsc] = createSignal(true)

  const rows = createMemo(() => {
    const g = props.store.graph()
    if (!g) return []
    const q = props.store.query().toLowerCase()
    const filtered = q
      ? g.nodes.filter(
          (n) =>
            n.title.toLowerCase().includes(q) ||
            n.status.toLowerCase().includes(q),
        )
      : g.nodes

    // Edge degree per node.
    const edgeCount = new Map<string, number>()
    for (const e of g.edges) {
      edgeCount.set(e.fromId, (edgeCount.get(e.fromId) ?? 0) + 1)
      edgeCount.set(e.toId, (edgeCount.get(e.toId) ?? 0) + 1)
    }

    const sorted = [...filtered].sort((a, b) => {
      const k = sort()
      let cmp = 0
      if (k === 'title') cmp = a.title.localeCompare(b.title)
      else if (k === 'status') cmp = a.status.localeCompare(b.status)
      else if (k === 'children') cmp = (a.childCount ?? 0) - (b.childCount ?? 0)
      else if (k === 'edges')
        cmp = (edgeCount.get(a.id) ?? 0) - (edgeCount.get(b.id) ?? 0)
      return asc() ? cmp : -cmp
    })
    return sorted.map((n) => ({ ...n, edges: edgeCount.get(n.id) ?? 0 }))
  })

  const toggleSort = (k: SortKey): void => {
    if (sort() === k) setAsc(!asc())
    else {
      setSort(k)
      setAsc(true)
    }
  }

  const arrow = (k: SortKey): string =>
    sort() === k ? (asc() ? ' ↑' : ' ↓') : ''

  const onRowClick = (node: GraphNode): void => {
    // Set focal so the flow view picks up this node when switched to.
    props.store.setFocal(node.id)
    if (node.childCount > 0) props.store.drill(node.id, node.title)
    else props.store.setFocused(node.id)
  }

  return (
    <div class="list-view">
      <table>
        <thead>
          <tr>
            <th onClick={() => toggleSort('title')}>title{arrow('title')}</th>
            <th onClick={() => toggleSort('status')}>
              status{arrow('status')}
            </th>
            <th onClick={() => toggleSort('children')}>
              children{arrow('children')}
            </th>
            <th onClick={() => toggleSort('edges')}>edges{arrow('edges')}</th>
          </tr>
        </thead>
        <tbody>
          <For each={rows()}>
            {(row) => (
              <tr class="list-row" onClick={() => onRowClick(row)}>
                <td class="title">{row.title}</td>
                <td>
                  <span class={`badge badge-${row.status}`}>{row.status}</span>
                </td>
                <td>{row.childCount > 0 ? row.childCount : ''}</td>
                <td>{row.edges > 0 ? row.edges : ''}</td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
      <div class="list-footer">{rows().length} facets</div>
    </div>
  )
}
