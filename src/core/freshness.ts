// Pure logic for per-root freshness (TE-15: newly created facets appear
// without a hard refresh).
//
// DIAGNOSIS (2026-06-11, live wire watch): trak pushes NOTHING to other
// connected sessions on facet.create/update/delete — an idle authenticated
// observer WS received zero frames while a second connection created,
// updated and deleted a facet. The protocol has no broadcast channel and
// the API surface has no subscribe/watch method (verified against the full
// facet.* method list), so live insertion is impossible client-side. The
// backend gap is filed under TRAK-EXEC; this module is the UI fallback:
//
//   * a per-root freshness clock — a loaded root older than ROOT_STALE_MS
//     refetches (in the background) on the next navigator expand / dossier
//     visit;
//   * a manual per-root refresh affordance in the navigator.
//
// Framework-free and DOM-free — bun-testable. The workload-store wires
// these into ensureRoot / refreshRoot / openDossier.

/** A loaded root refetches on next use when its subtree is older than this. */
export const ROOT_STALE_MS = 2 * 60_000

/** Never-recorded clocks read as stale (a refetch can only help). */
export function isStale(
  loadedAt: number | undefined,
  now: number,
  ttl: number = ROOT_STALE_MS,
): boolean {
  return loadedAt === undefined || now - loadedAt >= ttl
}

export interface ParentLinked {
  id: string
  parentId: string | null
}

/** The root (parentId-less ancestor) of `id` in the map; null for unknown
 *  ids, broken chains, and cycles. */
export function rootOfNode(
  byId: ReadonlyMap<string, ParentLinked>,
  id: string,
): string | null {
  const seen = new Set<string>()
  let cur = byId.get(id)
  while (cur) {
    if (!cur.parentId) return cur.id
    if (seen.has(cur.id)) return null
    seen.add(cur.id)
    cur = byId.get(cur.parentId)
  }
  return null
}

/**
 * Replace ONE root's subtree inside the union map: every node whose parent
 * chain resolves to `rootId` is dropped (this is what removes server-side
 * deletions), then the fresh subtree is inserted (creations + updates).
 * Other roots' nodes — and orphans whose chain doesn't resolve — pass
 * through untouched.
 */
export function mergeRootSubtree<N extends ParentLinked>(
  prev: ReadonlyMap<string, N>,
  rootId: string,
  fresh: ReadonlyMap<string, N>,
): Map<string, N> {
  const next = new Map<string, N>()
  for (const [id, node] of prev) {
    if (rootOfNode(prev, id) === rootId) continue
    next.set(id, node)
  }
  for (const [id, node] of fresh) next.set(id, node)
  return next
}
