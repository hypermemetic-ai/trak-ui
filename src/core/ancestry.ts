// Shared ancestry resolution — framework-agnostic, bun-testable.
//
// Extracted from core/inbox.ts (nav-consolidation step 1) so both the
// approval inbox (grouping by root epic) and the Browse destination
// (ancestry breadcrumbs, deep-link crumb building) walk parent chains
// through the same memoized machinery.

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

/**
 * Walk one facet's parent chain upward, returning the full chain in
 * ROOT-FIRST order INCLUDING the facet itself:
 *
 *   [root, ..., grandparent, parent, self]
 *
 * `cache` persists across calls (caller-owned), so building a breadcrumb
 * for a sibling or re-selecting the same facet costs zero fetches. Cycles
 * and unreadable ancestors terminate the walk (the last reachable node
 * becomes the root). Returns [] when `id` itself cannot be resolved.
 */
export async function resolveChain(
  id: string,
  fetchNode: (id: string) => Promise<AncestryNode | null>,
  cache: Map<string, AncestryNode>,
): Promise<AncestryNode[]> {
  const chain: AncestryNode[] = []
  const seen = new Set<string>()
  let curId: string | null = id
  while (curId && !seen.has(curId)) {
    seen.add(curId)
    let node: AncestryNode | undefined = cache.get(curId)
    if (!node) {
      const fetched: AncestryNode | null = await fetchNode(curId).catch(() => null)
      if (!fetched) break
      cache.set(curId, fetched)
      node = fetched
    }
    chain.push(node)
    curId = node.parentId ?? null
  }
  return chain.reverse()
}
