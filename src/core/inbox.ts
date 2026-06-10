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
import type { Ancestry } from './ancestry'
import { topoOrder, type DagEdge } from './dag'

// Ancestry resolution moved to core/ancestry.ts (shared with Browse's
// breadcrumbs). Re-exported here so existing imports keep working.
export {
  resolveAncestry,
  type Ancestry,
  type AncestryNode,
  type AncestryResult,
} from './ancestry'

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

/** Urgent-promotion semantics (TE-5). `meta.priority` is free text; the
 *  promoted tier is the literal "urgent" (case-insensitive). The backend
 *  treats `priority: ""` as cleared, so both "" and absent read as
 *  no-priority here. */
export function isUrgentPriority(priority: string | null | undefined): boolean {
  return typeof priority === 'string' && priority.trim().toLowerCase() === 'urgent'
}

/** Sort by createdAt (ISO-8601 strings compare lexicographically), with
 *  urgent items first regardless of date (TE-5: urgent-first inside groups;
 *  the date order is preserved within each tier). */
export function sortItems(
  items: readonly PendingItem[],
  order: SortOrder,
): PendingItem[] {
  const sorted = [...items].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const dated = order === 'newest' ? sorted.reverse() : sorted
  return [
    ...dated.filter((it) => isUrgentPriority(it.priority)),
    ...dated.filter((it) => !isUrgentPriority(it.priority)),
  ]
}

/**
 * Split urgent items out of an (already filtered + sorted) list — the pinned
 * URGENT section renders `urgent` at the very top of the inbox, across all
 * groups; `rest` flows into the normal epic grouping. Order is preserved.
 */
export function splitUrgent(items: readonly PendingItem[]): {
  urgent: PendingItem[]
  rest: PendingItem[]
} {
  const urgent: PendingItem[] = []
  const rest: PendingItem[] = []
  for (const it of items) (isUrgentPriority(it.priority) ? urgent : rest).push(it)
  return { urgent, rest }
}

/**
 * Dependency-first order inside a group (TE-6): items that other items in
 * the SAME list depend on move above their dependents; everything else
 * keeps the caller's order (urgent/date sort acts as the in-rank tiebreak).
 * Cycle-safe — see topoOrder.
 */
export function orderByDependency(
  items: readonly PendingItem[],
  edges: readonly DagEdge[],
): PendingItem[] {
  return topoOrder(items, (it) => it.id, edges)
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
 * Group items like groupItems, but split the group whose root is
 * `splitRootId` into per-child groups one level below it.
 *
 * Rationale (inbox re-add): the original inbox grouped by ABSOLUTE root,
 * which was the epic/repo level pre-restructure. The Workload super-root
 * landed since — absolute-root grouping now collapses the entire execution
 * tree into one giant "Workload" group. Splitting one level below the
 * super-root restores the epic-level groups; pending facets OUTSIDE the
 * split root (old workspace roots, orphans) keep their absolute-root group.
 *
 * `titleOf` resolves titles for the sub-root group ids (the epic facets are
 * usually not themselves pending, so their titles are not in the item set —
 * the caller typically has them in the DAG store).
 */
export function groupItemsUnder(
  items: readonly PendingItem[],
  splitRootId: string | null,
  titleOf: (id: string) => string | undefined,
): InboxGroup[] {
  if (!splitRootId) return groupItems(items)
  const groups = new Map<string, InboxGroup>()
  for (const it of items) {
    let key = it.rootId
    let title = it.rootTitle
    if (it.rootId === splitRootId) {
      // ancestors is nearest-first, root LAST: the child-of-root level is
      // the second-from-last entry — or the item itself when it is a direct
      // child of the split root.
      const idx = it.ancestors.indexOf(splitRootId)
      key = idx > 0 ? it.ancestors[idx - 1]! : it.id
      title = key === it.id ? it.title : (titleOf(key) ?? shortId(key))
    }
    let g = groups.get(key)
    if (!g) {
      g = { rootId: key, rootTitle: title, items: [] }
      groups.set(key, g)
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
