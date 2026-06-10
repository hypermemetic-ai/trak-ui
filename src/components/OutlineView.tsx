// Outline — the default Browse lens. TreeView merged with ListView's sort
// affordances (ListView itself is deleted: it was the outline minus
// hierarchy).
//
// Click idioms (nav-consolidation):
//   * single click on a row  -> select (detail panel) — works for CONTAINERS
//                               too, which is the headline fix: epic bodies
//                               are finally readable
//   * chevron                -> expand/collapse in place (lazy-loads children)
//   * double click           -> drill (re-scope Browse to the row)

import { For, Show, createSignal, createMemo, createEffect } from 'solid-js'
import type { ScopeStore } from '@core/scope-store'
import type { GraphNode } from '@core/graph'

type SortKey = 'title' | 'status' | 'children'

interface TreeRow {
  node: GraphNode
  depth: number
  hasChildren: boolean
}

export interface OutlineViewProps {
  store: ScopeStore
}

export function OutlineView(props: OutlineViewProps) {
  const [expanded, setExpanded] = createSignal<Set<string>>(new Set())
  const [sort, setSort] = createSignal<SortKey>('title')
  const [asc, setAsc] = createSignal(true)

  // Reset expansion state on scope change so a fresh subtree starts collapsed.
  createEffect(() => {
    props.store.current()
    setExpanded(new Set<string>())
  })

  const compare = (a: GraphNode, b: GraphNode): number => {
    const k = sort()
    let cmp = 0
    if (k === 'title') cmp = a.title.localeCompare(b.title)
    else if (k === 'status') cmp = a.status.localeCompare(b.status)
    else if (k === 'children') cmp = (a.childCount ?? 0) - (b.childCount ?? 0)
    if (cmp === 0) cmp = a.title.localeCompare(b.title)
    return asc() ? cmp : -cmp
  }

  const rows = createMemo<TreeRow[]>(() => {
    const g = props.store.graph()
    if (!g) return []
    const q = props.store.query().toLowerCase()

    // parent → children
    const childrenOf = new Map<string | null, GraphNode[]>()
    for (const n of g.nodes) {
      const pid = n.parentId ?? null
      const bucket = childrenOf.get(pid) ?? []
      bucket.push(n)
      childrenOf.set(pid, bucket)
    }

    const result: TreeRow[] = []
    const walk = (parentId: string | null, depth: number): void => {
      const kids = (childrenOf.get(parentId) ?? []).slice().sort(compare)
      for (const k of kids) {
        const matches = !q || k.title.toLowerCase().includes(q)
        const hasChildren =
          (childrenOf.get(k.id)?.length ?? 0) > 0 || k.childCount > 0
        if (matches) result.push({ node: k, depth, hasChildren })
        if (expanded().has(k.id)) walk(k.id, depth + 1)
      }
    }
    // Top-level rows are the CURRENT SCOPE'S children: at the workspace
    // that's the roots (parentId null); at a drilled scope the loaded
    // children carry parentId = the scope root (the root facet itself is
    // represented by the breadcrumb, not a row).
    walk(props.store.current().rootId, 0)
    return result
  })

  const toggle = (id: string): void => {
    const s = new Set(expanded())
    if (s.has(id)) {
      s.delete(id)
    } else {
      s.add(id)
      // Lazy-load children if not already in the graph.
      void props.store.expandFacet(id)
    }
    setExpanded(s)
  }

  const toggleSort = (k: SortKey): void => {
    if (sort() === k) setAsc(!asc())
    else {
      setSort(k)
      setAsc(true)
    }
  }

  const arrow = (k: SortKey): string => (sort() === k ? (asc() ? ' ↑' : ' ↓') : '')

  return (
    <div class="tree-view outline-view">
      <div class="outline-toolbar">
        <span class="outline-sort-label">sort:</span>
        <button type="button" class="outline-sort" onClick={() => toggleSort('title')}>
          title{arrow('title')}
        </button>
        <button type="button" class="outline-sort" onClick={() => toggleSort('status')}>
          status{arrow('status')}
        </button>
        <button
          type="button"
          class="outline-sort"
          onClick={() => toggleSort('children')}
        >
          children{arrow('children')}
        </button>
        <span class="outline-count">{rows().length} rows</span>
      </div>
      <For each={rows()}>
        {(row) => (
          <div
            class={`tree-row ${props.store.selected() === row.node.id ? 'is-selected' : ''}`}
            style={`padding-left:${row.depth * 24}px`}
            data-facet-id={row.node.id}
          >
            <Show when={row.hasChildren} fallback={<span class="tree-spacer" />}>
              <button
                type="button"
                class="tree-toggle"
                onClick={(e) => {
                  e.stopPropagation()
                  toggle(row.node.id)
                }}
              >
                {expanded().has(row.node.id) ? '▾' : '▸'}
              </button>
            </Show>
            <span class={`badge badge-${row.node.status}`}>{row.node.status}</span>
            <span
              class="tree-title"
              onClick={() => props.store.setSelected(row.node.id)}
              onDblClick={() => {
                if (row.hasChildren) props.store.drill(row.node.id, row.node.title)
              }}
            >
              {row.node.title}
            </span>
            <Show when={row.node.childCount > 0}>
              <span class="tree-count">{row.node.childCount}</span>
            </Show>
          </div>
        )}
      </For>
    </div>
  )
}
