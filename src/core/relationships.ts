// TE-26: Relationships — EVERY edge on a facet, both directions, all kinds.
//
// The Dossier's "Dependencies" prose (core/dossier.ts#depGroups) only sees the
// edges the WorkloadStore loaded, and the store only fetches OUTGOING links of
// its cohort — so inbound edges and non-depends_on kinds whose other endpoint
// sits outside the loaded subtree are invisible. This module is the honest,
// self-contained answer: feed it the raw `facet.links(id, 'both')` result and
// it produces a flat, grouped, direction-aware row set for the open facet.
//
// Pure: no I/O. The reactive fetch + title resolution lives in
// core/relationships-store.ts; the panel renders RelGroup[].

import type { DagEdge } from './dag'

/** The four kinds trak accepts (EdgeKind in the generated client). Any other
 *  value trak rejects on write, so we never expect to see one — but if a
 *  future kind appears we surface it verbatim rather than dropping the edge. */
export const REL_KINDS = ['depends_on', 'blocks', 'relates_to', 'duplicates'] as const

export type RelDirection = 'out' | 'in'

/** One edge on the facet, resolved against the open node. */
export interface RelEdge {
  /** The other endpoint (never the open facet). */
  otherId: string
  kind: string
  /** 'out' = the open facet is the edge SOURCE (fromId); 'in' = the TARGET. */
  direction: RelDirection
}

/** Per-kind bucket, outbound and inbound separated. */
export interface RelGroup {
  kind: string
  /** Human label for the kind (Title Case). */
  label: string
  out: RelEdge[]
  in: RelEdge[]
}

/** Title-case a kind for display: `relates_to` -> "Relates to". */
export function relKindLabel(kind: string): string {
  const words = kind.split('_')
  if (words.length === 0) return kind
  const [first, ...rest] = words
  return [first!.charAt(0).toUpperCase() + first!.slice(1), ...rest].join(' ')
}

/** Unicode arrow for a direction (→ out / ← in). */
export function relArrow(dir: RelDirection): string {
  return dir === 'out' ? '→' : '←'
}

/**
 * Project a facet's raw edges (from `facet.links(id, 'both')`) onto the open
 * node and bucket them by kind, splitting each kind into outbound/inbound.
 *
 *  * Self-edges (fromId === toId) are dropped — they aren't relationships.
 *  * Edges touching neither endpoint of `id` are dropped (defensive; the
 *    'both' query shouldn't return any, but a merged store edge-set might).
 *  * Duplicate (otherId, kind, direction) triples are collapsed once — trak
 *    can't store a dup, but a both-directions stream can echo the same edge
 *    from each endpoint when the store edge-set is the source.
 *
 * Groups come back in REL_KINDS order, then any unknown kinds alphabetically,
 * and only groups with at least one edge are returned.
 */
export function relGroups(id: string, edges: readonly DagEdge[]): RelGroup[] {
  const byKind = new Map<string, { out: RelEdge[]; in: RelEdge[] }>()
  const seen = new Set<string>()
  for (const e of edges) {
    if (e.fromId === e.toId) continue
    const out = e.fromId === id
    const inbound = e.toId === id
    if (!out && !inbound) continue
    const otherId = out ? e.toId : e.fromId
    const direction: RelDirection = out ? 'out' : 'in'
    const dedupeKey = `${e.kind}|${direction}|${otherId}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    let bucket = byKind.get(e.kind)
    if (!bucket) {
      bucket = { out: [], in: [] }
      byKind.set(e.kind, bucket)
    }
    bucket[direction].push({ otherId, kind: e.kind, direction })
  }

  const order = (kind: string): number => {
    const i = (REL_KINDS as readonly string[]).indexOf(kind)
    return i === -1 ? REL_KINDS.length : i
  }
  return [...byKind.keys()]
    .sort((a, b) => {
      const d = order(a) - order(b)
      return d !== 0 ? d : a.localeCompare(b)
    })
    .map((kind) => {
      const bucket = byKind.get(kind)!
      return { kind, label: relKindLabel(kind), out: bucket.out, in: bucket.in }
    })
}

/** Total edge count across all groups (for the panel header / empty test). */
export function relCount(groups: readonly RelGroup[]): number {
  let n = 0
  for (const g of groups) n += g.out.length + g.in.length
  return n
}
