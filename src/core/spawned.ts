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

/** Every facet whose `meta.conversation` is exactly `conversationId`. The
 *  conversation facet itself is excluded (a conversation doesn't spawn
 *  itself). Order is preserved from the input. */
export function spawnedBy(facets: readonly Facet[], conversationId: string): SpawnedItem[] {
  const out: SpawnedItem[] = []
  for (const f of facets) {
    if (f.id === conversationId) continue
    if (conversationOf(f) === conversationId) {
      out.push({ id: f.id, title: f.title, status: f.status, homeId: f.parentId ?? null })
    }
  }
  return out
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
