// Conversation-provenance gather (CONV-GATHER): a conversation facet's real
// work is rarely its parent_id subtree — it is scattered OUT across the forest
// and provenance-linked back via `meta.conversation == <conversation id>`.
//
// This module is the PURE logic: given a flat facet list (the tenant-wide grep
// the Inbox already runs, but across ALL statuses) and the conversation's id,
// filter to the provenance-tagged artifacts and group them by HOME (parentId)
// so the dossier can render "what this conversation spawned" in one panel.
//
// No I/O here — the reactive store (spawned-store.ts) feeds it the grep result;
// when Build A (backend query-by-meta) lands, only the data source swaps.

import type { Facet } from '../lib/trak/refs/types'
import type { DagEdge, DagNode } from './dag'

/** A facet that names this conversation in its provenance meta. */
export interface SpawnedItem {
  id: string
  title: string
  status: string
  /** The facet's home — its parent_id (null = a forest root). */
  homeId: string | null
  /** meta.tags verbatim (e.g. trak-ui, plexus-trak, skills). Drives the
   *  project + concept grouping axes; never null (empty when absent). */
  tags: string[]
}

/** One home (parent) and the spawned facets that live under it. */
export interface SpawnedGroup {
  /** The home facet id (null = roots / homeless). */
  homeId: string | null
  /** Resolved home title when known (the store passes a lookup); else null. */
  homeTitle: string | null
  items: SpawnedItem[]
}

/** Read `meta.conversation` off a facet's (loosely-typed) meta bag. The
 *  generated FacetMeta only declares priority/tags, so provenance lives in the
 *  extensible remainder — read it defensively as a string. */
export function conversationOf(facet: Facet): string | null {
  const meta = facet.meta as unknown as Record<string, unknown> | null | undefined
  const v = meta?.['conversation']
  return typeof v === 'string' && v.length > 0 ? v : null
}

/** Read `meta.tags` off a facet defensively — always a string[] (empty when
 *  absent / malformed). Non-string entries are dropped; order is preserved.
 *  These tags carry the PROJECT axis (trak-ui, plexus-trak, skills, …). */
export function tagsOf(facet: Facet): string[] {
  const meta = facet.meta as unknown as Record<string, unknown> | null | undefined
  const v = meta?.['tags']
  if (!Array.isArray(v)) return []
  return v.filter((t): t is string => typeof t === 'string' && t.length > 0)
}

/** Every facet whose `meta.conversation` is exactly `conversationId`. The
 *  conversation facet itself is excluded (a conversation doesn't spawn
 *  itself). Order is preserved from the input. */
export function spawnedBy(facets: readonly Facet[], conversationId: string): SpawnedItem[] {
  const out: SpawnedItem[] = []
  for (const f of facets) {
    if (f.id === conversationId) continue
    if (conversationOf(f) === conversationId) {
      out.push({
        id: f.id,
        title: f.title,
        status: f.status,
        homeId: f.parentId ?? null,
        tags: tagsOf(f),
      })
    }
  }
  return out
}

/** Drop archived items from a spawned set unless `showArchived`. The SPAWNED
 *  gather runs across ALL statuses (so closed/done artifacts show), which also
 *  pulls in archived facets; this honors the global hide-archived toggle the
 *  trees/DAG already respect (core/dag.ts#renderableChildren). Pure + order-
 *  preserving so it can sit in front of both the list and the DAG node-set. */
export function visibleSpawned(
  items: readonly SpawnedItem[],
  showArchived: boolean,
): SpawnedItem[] {
  return showArchived
    ? [...items]
    : items.filter((it) => it.status.toLowerCase() !== 'archived')
}

/** Convert gathered facets to flat DagNodes (the shape the Execution-DAG
 *  renderer + ScopeDagSvg lookups want). These nodes back the SPAWNED DAG
 *  directly so the spawned facets render even when they are NOT in the
 *  WorkloadStore's loaded subtree (the gather pulls from across the forest).
 *  Order is preserved from the input. */
export function toDagNodes(facets: readonly Facet[]): DagNode[] {
  return facets.map((f) => ({
    id: f.id,
    title: f.title,
    status: f.status,
    parentId: f.parentId ?? null,
    body: f.body ?? null,
    meta: (f.meta ?? {}) as unknown as Record<string, unknown>,
    owner: f.owner,
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
  }))
}

/** The INTER-edges of a node-set: edges whose BOTH endpoints are in `ids`.
 *  This is the cross-home wiring that makes the spawned set a DAG (a build's
 *  depends_on into a spike, a spike's supports back to the scope, TE-22
 *  stacked on TE-21). Edges with an endpoint OUTSIDE the gathered set are
 *  dropped — they point at work this conversation did not spawn, so they have
 *  no node to anchor to in this view. Self-edges drop. Deduped per
 *  (kind, from, to). Order is preserved from the input. */
export function interEdges(edges: readonly DagEdge[], ids: ReadonlySet<string>): DagEdge[] {
  const out: DagEdge[] = []
  const seen = new Set<string>()
  for (const e of edges) {
    if (e.fromId === e.toId) continue
    if (!ids.has(e.fromId) || !ids.has(e.toId)) continue
    const key = `${e.kind}:${e.fromId}|${e.toId}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ fromId: e.fromId, toId: e.toId, kind: e.kind })
  }
  return out
}

/** Group spawned items by home (parentId). Homes are ordered by first
 *  appearance; the homeless group (parentId null) sorts last. `titleOf`
 *  resolves a home id to a display title when the home facet is loaded. */
export function groupByHome(
  items: readonly SpawnedItem[],
  titleOf: (id: string) => string | undefined = () => undefined,
): SpawnedGroup[] {
  const order: (string | null)[] = []
  const byHome = new Map<string | null, SpawnedItem[]>()
  for (const it of items) {
    const key = it.homeId
    if (!byHome.has(key)) {
      byHome.set(key, [])
      order.push(key)
    }
    byHome.get(key)!.push(it)
  }
  // Named homes first (input order), the homeless bucket last.
  order.sort((a, b) => {
    if (a === b) return 0
    if (a === null) return 1
    if (b === null) return -1
    return 0
  })
  return order.map((homeId) => ({
    homeId,
    homeTitle: homeId !== null ? (titleOf(homeId) ?? null) : null,
    items: byHome.get(homeId)!,
  }))
}

// ─── TE-25: group-by-axis (organize switcher) ───────────────────────────────
// The SPAWNED set is a flat archipelago when drawn ONLY by depends_on (sparse).
// The real structure is already in the data: parent_id is the MILESTONE, tags
// are the PROJECT. These pure functions surface that structure as labeled
// buckets; the dependency DAG stays one lens (rendered by the existing
// layoutScopeDag path, not here). Mirrors the inbox's lens switcher shape
// (core/work-views.ts): an axis enum + labels + a pure dispatcher.

/** The organize axes, in switcher order. `dependency` is rendered by the DAG
 *  path (not a grouping); the other three return labeled buckets here. */
export type GroupAxis = 'dependency' | 'project' | 'milestone' | 'concept'

export const GROUP_AXES: readonly GroupAxis[] = [
  'dependency',
  'project',
  'milestone',
  'concept',
]

export const AXIS_LABELS: Record<GroupAxis, string> = {
  dependency: 'Dependency',
  project: 'Project',
  milestone: 'Milestone',
  concept: 'Concept',
}

/** One labeled bucket of spawned items under an organize axis. `key` is the
 *  stable grouping key (a tag, a home id, or null for the catch-all); `label`
 *  is the display string; `homeId` is set only on the milestone axis so the
 *  bucket can still render its clickable home link. */
export interface AxisGroup {
  key: string | null
  label: string
  /** Set only when the bucket IS a facet (milestone home) — enables the
   *  navigate-to-home link. Null on project/concept/catch-all buckets. */
  homeId: string | null
  items: SpawnedItem[]
}

/** Catch-all bucket label for items the axis can't place (no tag / no home). */
const NO_PROJECT = '· untagged'
const NO_CONCEPT = '· other'

/** Group by PROJECT (tags). A facet fans OUT into every one of its tags, so a
 *  facet tagged {trak-ui, view} appears under both buckets — a project axis is
 *  inherently many-to-many. Buckets are ordered by first appearance; the
 *  untagged catch-all sorts last. Items keep input order within a bucket. */
export function groupByProject(items: readonly SpawnedItem[]): AxisGroup[] {
  const order: string[] = []
  const byTag = new Map<string, SpawnedItem[]>()
  const untagged: SpawnedItem[] = []
  for (const it of items) {
    if (it.tags.length === 0) {
      untagged.push(it)
      continue
    }
    for (const tag of it.tags) {
      let arr = byTag.get(tag)
      if (!arr) {
        arr = []
        byTag.set(tag, arr)
        order.push(tag)
      }
      arr.push(it)
    }
  }
  const groups: AxisGroup[] = order.map((tag) => ({
    key: tag,
    label: tag,
    homeId: null,
    items: byTag.get(tag)!,
  }))
  if (untagged.length > 0) {
    groups.push({ key: null, label: NO_PROJECT, homeId: null, items: untagged })
  }
  return groups
}

/** Group by MILESTONE (parent scope). This IS the home grouping — a thin
 *  adapter over groupByHome into the uniform AxisGroup shape so the switcher
 *  treats every axis alike. `titleOf` resolves a home id to a display title. */
export function groupByMilestone(
  items: readonly SpawnedItem[],
  titleOf: (id: string) => string | undefined = () => undefined,
): AxisGroup[] {
  return groupByHome(items, titleOf).map((g) => ({
    key: g.homeId,
    label: g.homeId === null ? 'forest root' : (g.homeTitle ?? g.homeId),
    homeId: g.homeId,
    items: g.items,
  }))
}

/** Group by CONCEPT: a binary partition around a chosen tag/keyword — the
 *  facets that carry `concept` (case-insensitive substring of any tag) vs the
 *  rest. An empty/whitespace concept yields a single "· other" bucket of
 *  everything (no concept chosen yet). The matching bucket sorts first. */
export function groupByConcept(items: readonly SpawnedItem[], concept: string): AxisGroup[] {
  const needle = concept.trim().toLowerCase()
  if (needle.length === 0) {
    return items.length > 0
      ? [{ key: null, label: NO_CONCEPT, homeId: null, items: [...items] }]
      : []
  }
  const matches: SpawnedItem[] = []
  const rest: SpawnedItem[] = []
  for (const it of items) {
    if (it.tags.some((t) => t.toLowerCase().includes(needle))) matches.push(it)
    else rest.push(it)
  }
  const groups: AxisGroup[] = []
  if (matches.length > 0) {
    groups.push({ key: needle, label: concept.trim(), homeId: null, items: matches })
  }
  if (rest.length > 0) {
    groups.push({ key: null, label: NO_CONCEPT, homeId: null, items: rest })
  }
  return groups
}

/** Distinct tags across the spawned set, ordered by first appearance — the
 *  candidate concepts the concept-axis chooser offers. */
export function spawnedTags(items: readonly SpawnedItem[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const it of items) {
    for (const tag of it.tags) {
      if (seen.has(tag)) continue
      seen.add(tag)
      out.push(tag)
    }
  }
  return out
}

/** Group the spawned set along an organize axis. `dependency` returns no
 *  buckets (it is rendered by the DAG path); the others dispatch to the pure
 *  groupers above. Keeps the switcher's data path a single call. */
export function groupSpawned(
  axis: GroupAxis,
  items: readonly SpawnedItem[],
  opts: { titleOf?: (id: string) => string | undefined; concept?: string } = {},
): AxisGroup[] {
  switch (axis) {
    case 'dependency':
      return []
    case 'project':
      return groupByProject(items)
    case 'milestone':
      return groupByMilestone(items, opts.titleOf)
    case 'concept':
      return groupByConcept(items, opts.concept ?? '')
  }
}
