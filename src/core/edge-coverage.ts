// Pure logic for per-facet edge coverage (TE-17: lazy-root edges missing —
// PLEXUS-FLOW rendered as a flat row because the client lost/never loaded
// the depends_on links for a lazily-loaded root).
//
// DIAGNOSIS (2026-06-11, TE-17): edges load as OUTGOING facet.links calls
// per facet id, but the old edge list had no notion of WHICH ids were
// covered, and the global refresh path did a wholesale last-writer-wins
// `setEdges(found)` over only the ids IT was asked about. Two silent holes:
//
//   1. THE BOOT WIPE (deterministic on cold deep-links): boot's refresh
//      kicks off a whole-union edge "replace" (~456 links calls for the
//      Workload tree). A lazy root loaded DURING that window (deep link
//      /f/<id> into an unloaded tree, an early navigator expand, ?root=)
//      appends its edges quickly (small subtree) — then the slow replace
//      lands LAST and clobbers them. Nothing ever refetched: ensureRoot is
//      loaded-guarded and refreshRoot fetched edges for NEW ids only.
//
//   2. THE WIRED-AFTER-LOAD GAP (TE-15 interaction): a stale-root refetch
//      merged new facets and fetched links for the NEW ids only — links
//      created LATER between already-known facets (create the stage facets,
//      wire the 19 depends_on edges a minute later — exactly how
//      PLEXUS-FLOW was authored) were invisible until a full reload.
//
// The fix this module carries the bookkeeping for: every id whose outgoing
// links have landed is COVERED (with a timestamp). Edge writes are scoped
// merges — "replace edges FROM these ids, keep everything else" — so
// concurrent fetches commute instead of racing. Consumers (the dossier's
// fetch-on-focus, the canvas visible-set guarantee) ask ensureEdges() for
// the ids they are about to lay out; covered-and-fresh ids cost zero RPC.
//
// Framework-free and DOM-free — everything here is bun-testable.

import type { DagEdge } from './dag'

/** A focused cohort refetches its links when its coverage is older than
 *  this (heals links wired AFTER the facets were first seen — the
 *  PLEXUS-FLOW authoring pattern). Matches the TE-15 root TTL. */
export const EDGE_STALE_MS = 2 * 60_000

/**
 * The subset of `ids` that needs an outgoing-links fetch: never covered,
 * or covered longer than `maxAgeMs` ago — unless a fetch for the id is
 * already in flight. `maxAgeMs = Infinity` means "ensure once, never
 * refresh"; `0` forces a refetch of everything not in flight.
 */
export function idsNeedingEdges(
  coverage: ReadonlyMap<string, number>,
  inFlight: ReadonlySet<string>,
  ids: readonly string[],
  maxAgeMs: number,
  now: number,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    if (seen.has(id) || inFlight.has(id)) continue
    seen.add(id)
    const at = coverage.get(id)
    if (at === undefined || now - at >= maxAgeMs) out.push(id)
  }
  return out
}

/**
 * Scoped edge merge: drop every previous edge whose fromId is in
 * `fetchedIds` (their outgoing set was just re-read — stale entries and
 * server-side deletions fall out), keep everything else, append `found`.
 *
 * Because each merge only touches edges FROM the ids it actually fetched,
 * concurrent merges over disjoint id sets commute — the boot-time
 * whole-union fetch can no longer clobber a lazy root's freshly appended
 * edges (TE-17 hole #1).
 */
export function mergeEdgesFor(
  prev: readonly DagEdge[],
  fetchedIds: ReadonlySet<string>,
  found: readonly DagEdge[],
): DagEdge[] {
  const out = prev.filter((e) => !fetchedIds.has(e.fromId))
  const seen = new Set(out.map((e) => `${e.fromId}|${e.kind}|${e.toId}`))
  for (const e of found) {
    const key = `${e.fromId}|${e.kind}|${e.toId}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(e)
  }
  return out
}

/** Drop edges (and coverage entries) for facets no longer in the union —
 *  the global-refresh prune. */
export function pruneEdgesTo(
  edges: readonly DagEdge[],
  liveIds: ReadonlySet<string>,
): DagEdge[] {
  return edges.filter((e) => liveIds.has(e.fromId))
}

export function pruneCoverageTo(
  coverage: ReadonlyMap<string, number>,
  liveIds: ReadonlySet<string>,
): Map<string, number> {
  const out = new Map<string, number>()
  for (const [id, at] of coverage) {
    if (liveIds.has(id)) out.set(id, at)
  }
  return out
}
