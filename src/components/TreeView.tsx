import { For, Show, createSignal, createMemo, createEffect } from 'solid-js'
import type { ScopeStore } from '@core/scope-store'
import type { GraphNode } from '@core/graph'

interface TreeRow {
  node: GraphNode
  depth: number
  hasChildren: boolean
}

export interface TreeViewProps {
  store: ScopeStore
}

export function TreeView(props: TreeViewProps) {
  const [expanded, setExpanded] = createSignal<Set<string>>(new Set())

  // Reset expansion state on scope change so a fresh subtree starts collapsed.
  // Within a scope, user-expanded nodes stay expanded.
  createEffect(() => {
    props.store.current()
    setExpanded(new Set<string>())
  })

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
      const kids = (childrenOf.get(parentId) ?? []).slice().sort((a, b) =>
        a.title.localeCompare(b.title),
      )
      for (const k of kids) {
        const matches = !q || k.title.toLowerCase().includes(q)
        const hasChildren =
          (childrenOf.get(k.id)?.length ?? 0) > 0 || k.childCount > 0
        if (matches) result.push({ node: k, depth, hasChildren })
        if (expanded().has(k.id)) walk(k.id, depth + 1)
      }
    }
    walk(null, 0)
    return result
  })

  const toggle = (id: string): void => {
    const s = new Set(expanded())
    if (s.has(id)) {
      s.delete(id)
    } else {
      s.add(id)
      // Lazy-load children if not already in the graph. Async — the tree will
      // re-render once data arrives.
      void props.store.expandFacet(id)
    }
    setExpanded(s)
  }

  const onTitleClick = (node: GraphNode, hasChildren: boolean): void => {
    // Set focal so the flow view picks up this node when switched to.
    props.store.setFocal(node.id)
    if (hasChildren) props.store.drill(node.id, node.title)
    else props.store.setFocused(node.id)
  }

  return (
    <div class="tree-view">
      <For each={rows()}>
        {(row) => (
          <div
            class="tree-row"
            style={`padding-left:${row.depth * 24}px`}
          >
            <Show
              when={row.hasChildren}
              fallback={<span class="tree-spacer" />}
            >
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
            <span class={`badge badge-${row.node.status}`}>
              {row.node.status}
            </span>
            <span
              class="tree-title"
              onClick={() => onTitleClick(row.node, row.hasChildren)}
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
