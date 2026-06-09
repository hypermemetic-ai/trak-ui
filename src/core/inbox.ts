// Pure approval-inbox domain logic — framework-agnostic, bun-testable.
//
// The inbox shows every facet with status=pending, grouped by the top-level
// ancestor (root epic/repo) each one sits under. The expensive part is
// ancestor resolution: 456 pending facets must NOT cost 456 RPCs. The
// strategy here:
//
//   1. One facet.grep({pattern: ".", status: "pending"}) returns the entire
//      pending set as full Facets (id, title, body, parentId, meta,
//      timestamps) in a single RPC (~50ms live).
//   2. resolveAncestry() walks parent chains. The pending set itself seeds
//      the cache (pending parents of pending children are free); only
//      ancestors OUTSIDE the pending set are fetched, deduped via a shared
//      promise-memo so concurrent walks never fetch the same id twice.
//      Total RPC cost = 1 grep + (#distinct non-pending ancestors), which is
//      bounded by the number of epics/repos (~tens), not by pending count.
//
// No SolidJS imports here — the reactive wrapper lives in inbox-store.ts.

import type { Facet } from '../lib/trak/refs/types'

/** Minimal node shape ancestry resolution needs. */
export interface AncestryNode {
  id: string
  title: string
  parentId?: string | null
}

/** Resolved ancestry for one facet. */
export interface Ancestry {
  /** Top-level ancestor id (the facet's own id when it is a root/orphan). */
  rootId: string
  rootTitle: string
  /** Ancestor ids, nearest parent first, root last. Empty for roots. */
  ancestors: string[]
}

export interface AncestryResult {
  byId: Map<string, Ancestry>
  /** How many fetchNode calls were actually issued (memoization metric). */
  fetches: number
}

/**
 * Resolve the top-level ancestor of every node by walking parentId chains.
 *
 * `nodes` seed the lookup cache, so chains that stay inside the input set
 * cost zero fetches. Unknown ancestors are fetched at most once across ALL
 * walks (shared promise-memo). A missing parent (deleted / unreadable) or a
 * cycle terminates the walk at the last known node, which then acts as the
 * root — orphans group under themselves rather than erroring the inbox.
 */
export async function resolveAncestry(
  nodes: readonly AncestryNode[],
  fetchNode: (id: string) => Promise<AncestryNode | null>,
): Promise<AncestryResult> {
  const cache = new Map<string, AncestryNode | null>()
  for (const n of nodes) cache.set(n.id, n)

  let fetches = 0
  const inflight = new Map<string, Promise<AncestryNode | null>>()
  const lookup = (id: string): Promise<AncestryNode | null> => {
    if (cache.has(id)) return Promise.resolve(cache.get(id) ?? null)
    let p = inflight.get(id)
    if (!p) {
      fetches += 1
      p = fetchNode(id)
        .catch(() => null)
        .then((node) => {
          cache.set(id, node)
          inflight.delete(id)
          return node
        })
      inflight.set(id, p)
    }
    return p
  }

  const byId = new Map<string, Ancestry>()
  await Promise.all(
    nodes.map(async (n) => {
      const ancestors: string[] = []
      const seen = new Set<string>([n.id])
      let cur: AncestryNode = n
      while (cur.parentId && !seen.has(cur.parentId)) {
        seen.add(cur.parentId)
        const parent = await lookup(cur.parentId)
        if (!parent) break // orphaned chain: treat `cur` as the root
        ancestors.push(parent.id)
        cur = parent
      }
      byId.set(n.id, { rootId: cur.id, rootTitle: cur.title, ancestors })
    }),
  )
  return { byId, fetches }
}

/** View-model for one pending facet, ancestry already resolved. */
export interface PendingItem {
  id: string
  title: string
  body: string | null
  parentId: string | null
  createdAt: string
  updatedAt: string
  tags: string[]
  priority: string | null
  rootId: string
  rootTitle: string
  /** Ancestor ids, nearest first (see Ancestry.ancestors). */
  ancestors: string[]
}

/** Merge raw facets with resolved ancestry into inbox view-models. */
export function buildItems(
  facets: readonly Facet[],
  ancestry: ReadonlyMap<string, Ancestry>,
): PendingItem[] {
  return facets.map((f) => {
    const a = ancestry.get(f.id)
    return {
      id: f.id,
      title: f.title,
      body: f.body ?? null,
      parentId: f.parentId ?? null,
      createdAt: f.createdAt,
      updatedAt: f.updatedAt,
      tags: f.meta?.tags ?? [],
      priority: f.meta?.priority ?? null,
      rootId: a?.rootId ?? f.id,
      rootTitle: a?.rootTitle ?? f.title,
      ancestors: a?.ancestors ?? [],
    }
  })
}

export type SortOrder = 'newest' | 'oldest'

/** Sort by createdAt (ISO-8601 strings compare lexicographically). */
export function sortItems(
  items: readonly PendingItem[],
  order: SortOrder,
): PendingItem[] {
  const sorted = [...items].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  return order === 'newest' ? sorted.reverse() : sorted
}

/** Case-insensitive title filter + exact tag filter (empty = no filter). */
export function filterItems(
  items: readonly PendingItem[],
  text: string,
  tag: string,
): PendingItem[] {
  const q = text.trim().toLowerCase()
  return items.filter((it) => {
    if (q && !it.title.toLowerCase().includes(q)) return false
    if (tag && !it.tags.includes(tag)) return false
    return true
  })
}

export interface InboxGroup {
  rootId: string
  rootTitle: string
  items: PendingItem[]
}

/**
 * Group items by top-level ancestor, preserving the input item order inside
 * each group. Groups are ordered by their first item's position in the input
 * — with newest-first input this surfaces the most recently active epics on
 * top (fresh work above the old backlog).
 */
export function groupItems(items: readonly PendingItem[]): InboxGroup[] {
  const groups = new Map<string, InboxGroup>()
  for (const it of items) {
    let g = groups.get(it.rootId)
    if (!g) {
      g = { rootId: it.rootId, rootTitle: it.rootTitle, items: [] }
      groups.set(it.rootId, g)
    }
    g.items.push(it)
  }
  return [...groups.values()]
}

/**
 * The pending facets that an "approve subtree" on `id` would flip: `id`
 * itself if pending, plus every pending facet whose ancestor chain contains
 * `id`. Never touches non-pending facets (they are not in `items`).
 */
export function pendingSubtreeOf(
  items: readonly PendingItem[],
  id: string,
): PendingItem[] {
  return items.filter((it) => it.id === id || it.ancestors.includes(id))
}

/** Distinct tags across the pending set, sorted, for the filter dropdown. */
export function collectTags(items: readonly PendingItem[]): string[] {
  const tags = new Set<string>()
  for (const it of items) for (const t of it.tags) tags.add(t)
  return [...tags].sort()
}

/** First 8 chars of a UUID — the short id rendered in rows. */
export function shortId(id: string): string {
  return id.slice(0, 8)
}

/** YYYY-MM-DD from an ISO timestamp (rendered as the created date). */
export function shortDate(iso: string): string {
  return iso.slice(0, 10)
}
