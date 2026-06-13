// Pure tree / expansion / edge logic for the Workload execution DAG.
//
// Framework-free and DOM-free — everything here is bun-testable. The
// workload-store wires these functions into SolidJS memos; DagView renders
// the result; EdgeLayer measures DOM anchors for the ids this module says
// are visible.

/** Flat facet shape the DAG works over (camelCase, post-transport). */
export interface DagNode {
  id: string
  title: string
  status: string
  parentId: string | null
  body: string | null
  /** Flattened meta bag — tags/priority plus arbitrary extras
   *  (machine_request arrives camelized as `machineRequest`). */
  meta: Record<string, unknown>
  owner: string
  createdAt: string
  updatedAt: string
}

export interface DagEdge {
  fromId: string
  toId: string
  kind: string
  /** TE-16: a synthetic edge standing in for a depends_on CHAIN that runs
   *  through hidden (filtered-out) nodes — rendered dashed ("there is a
   *  path, not a direct edge"). Never stored; produced by
   *  core/lens.ts#collapseThroughHidden. */
  elided?: boolean
}

/** Derived index over the flat facet list. */
export interface DagIndex {
  byId: Map<string, DagNode>
  /** parentId -> children sorted by createdAt (stable layout order). */
  childrenOf: Map<string, DagNode[]>
  rootId: string
}

// ─── Status palette mapping ─────────────────────────────────────────────────
// Statuses are free text server-side; these five get coherent colors from the
// GitHub-dark badge palette, anything else falls back to neutral.
export const KNOWN_STATUSES = ['pending', 'ready', 'active', 'done', 'archived'] as const

export function statusClass(status: string): string {
  const s = status.toLowerCase()
  return (KNOWN_STATUSES as readonly string[]).includes(s) ? `st-${s}` : 'st-other'
}

/** Is the facet flagged for machine pickup? (Wire key `machine_request`;
 *  the transport camelizes response keys, so accept both spellings.) */
export function isMachineRequested(meta: Record<string, unknown>): boolean {
  return meta['machineRequest'] === true || meta['machine_request'] === true
}

/** Is the facet promoted to urgent? (TE-5: `meta.priority` is free text —
 *  the promoted tier is the literal "urgent", case-insensitive. The backend
 *  clears with `priority: ""`, which reads as not-urgent here.) */
export function isUrgent(meta: Record<string, unknown>): boolean {
  const p = meta['priority']
  return typeof p === 'string' && p.trim().toLowerCase() === 'urgent'
}

// ─── Dependency resolution (TE-6) ───────────────────────────────────────────
// A dependency is SATISFIED when its target reached a terminal status —
// nothing more will happen to it. done = completed; superseded/canceled =
// resolved by lifecycle (the work won't block anyone anymore). Archived is
// NOT terminal: archived subtrees hide, they don't resolve.
export const TERMINAL_STATUSES = ['done', 'superseded', 'canceled', 'cancelled'] as const

export function isTerminalStatus(status: string): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status.toLowerCase())
}

/**
 * Stable dependency-first topological order (TE-6).
 *
 * Reorders `items` so that within the set, every depends_on target renders
 * before its dependents; ties (same rank) keep the INPUT order — callers
 * pass createdAt-sorted (or otherwise pre-sorted) lists and that order is
 * the tiebreak. Edges whose endpoints are not both in the set are ignored
 * (cross-level deps don't reorder siblings).
 *
 * Cycle-safe: when no progress is possible (a depends_on cycle in stored
 * data), the remaining items — the cycle plus anything downstream of it —
 * are appended in input order. Never hangs, never drops items.
 */
export function topoOrder<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  edges: readonly DagEdge[],
): T[] {
  if (items.length < 2) return [...items]
  const idSet = new Set(items.map(idOf))
  // id -> its dependency ids WITHIN the set (fromId depends_on toId).
  const depsOf = new Map<string, Set<string>>()
  for (const e of edges) {
    if (e.kind !== 'depends_on' || e.fromId === e.toId) continue
    if (!idSet.has(e.fromId) || !idSet.has(e.toId)) continue
    let s = depsOf.get(e.fromId)
    if (!s) {
      s = new Set()
      depsOf.set(e.fromId, s)
    }
    s.add(e.toId)
  }
  if (depsOf.size === 0) return [...items]

  const out: T[] = []
  const placed = new Set<string>()
  const remaining = [...items]
  while (remaining.length > 0) {
    // Kahn's, input-order-stable: take the FIRST remaining item whose
    // in-set dependencies are all placed.
    let took = false
    for (let i = 0; i < remaining.length; i++) {
      const id = idOf(remaining[i]!)
      const deps = depsOf.get(id)
      let free = true
      if (deps) {
        for (const d of deps) {
          if (!placed.has(d)) {
            free = false
            break
          }
        }
      }
      if (free) {
        out.push(remaining[i]!)
        placed.add(id)
        remaining.splice(i, 1)
        took = true
        break
      }
    }
    if (!took) {
      // Cycle: fall back to input order for everything left.
      out.push(...remaining)
      break
    }
  }
  return out
}

/**
 * Ids blocked by at least one OPEN dependency: a depends_on edge whose
 * target is known and not in a terminal status. Targets outside `byId`
 * (links out of the loaded subtree) don't block — we can't see their state,
 * and a false "blocked" is worse than a missing one.
 */
export function blockedIds(
  byId: ReadonlyMap<string, DagNode>,
  edges: readonly DagEdge[],
): Set<string> {
  const out = new Set<string>()
  for (const e of edges) {
    if (e.kind !== 'depends_on' || e.fromId === e.toId) continue
    const target = byId.get(e.toId)
    if (target && !isTerminalStatus(target.status)) out.add(e.fromId)
  }
  return out
}

// ─── Index building ─────────────────────────────────────────────────────────

export function buildIndex(
  nodes: readonly DagNode[],
  rootId: string,
  /** depends_on edges; when provided, siblings order dependency-first
   *  (TE-6) with the createdAt sort as the in-rank tiebreak. */
  edges: readonly DagEdge[] = [],
): DagIndex {
  const byId = new Map<string, DagNode>()
  for (const n of nodes) byId.set(n.id, n)

  const childrenOf = new Map<string, DagNode[]>()
  for (const n of nodes) {
    if (n.id === rootId) continue
    const pid = n.parentId
    if (!pid || !byId.has(pid)) continue
    let arr = childrenOf.get(pid)
    if (!arr) {
      arr = []
      childrenOf.set(pid, arr)
    }
    arr.push(n)
  }
  for (const [pid, arr] of childrenOf) {
    arr.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
    if (edges.length > 0) {
      childrenOf.set(
        pid,
        topoOrder(arr, (n) => n.id, edges),
      )
    }
  }
  return { byId, childrenOf, rootId }
}

export function childCount(index: DagIndex, id: string): number {
  return index.childrenOf.get(id)?.length ?? 0
}

const isArchived = (n: DagNode): boolean => n.status.toLowerCase() === 'archived'

/** Children of `id` that should render, honoring the archived filter.
 *  Archived nodes hide their ENTIRE subtree when hidden (pruned here). */
export function renderableChildren(
  index: DagIndex,
  id: string,
  showArchived: boolean,
): DagNode[] {
  const kids = index.childrenOf.get(id) ?? []
  return showArchived ? kids : kids.filter((k) => !isArchived(k))
}

/**
 * The set of node ids currently visible on the canvas: the root's children,
 * plus — recursively — the children of every visible node whose id is in
 * `open`. Archived subtrees are pruned unless showArchived. The Workload
 * root itself never renders (the DAG is rooted at it); neither do
 * top-level facets outside the subtree (they're simply not in the index).
 */
export function visibleIds(
  index: DagIndex,
  open: ReadonlySet<string>,
  showArchived: boolean,
): Set<string> {
  const out = new Set<string>()
  const walk = (parentId: string): void => {
    for (const child of renderableChildren(index, parentId, showArchived)) {
      out.add(child.id)
      if (open.has(child.id)) walk(child.id)
    }
  }
  walk(index.rootId)
  return out
}

/** A node is expandable when it has renderable children. */
export function isExpandable(index: DagIndex, id: string, showArchived: boolean): boolean {
  return renderableChildren(index, id, showArchived).length > 0
}

/**
 * Nesting-depth-limited visibility: every node within `maxDepth` containment
 * levels of the root, FULLY revealed down to that level — independent of the
 * open set. The root's direct children are depth 1, their children depth 2,
 * and so on; a node at depth `maxDepth` renders but its children do not.
 *
 * This is the "dial the depth down from All" view: where `visibleIds` walks
 * only the manually-expanded (open) frontier, this auto-reveals the whole
 * tree clipped to N levels. `maxDepth` is clamped to ≥ 1; `Infinity` yields
 * the entire (archived-filtered) subtree. Archived subtrees are pruned the
 * same way `renderableChildren` prunes them.
 */
export function depthLimitedIds(
  index: DagIndex,
  showArchived: boolean,
  maxDepth: number,
): Set<string> {
  const out = new Set<string>()
  const limit = Math.max(1, maxDepth)
  const walk = (parentId: string, depth: number): void => {
    for (const child of renderableChildren(index, parentId, showArchived)) {
      out.add(child.id)
      if (depth < limit) walk(child.id, depth + 1)
    }
  }
  walk(index.rootId, 1)
  return out
}

/** The deepest containment level reachable under the root (root's direct
 *  children = 1). Drives the depth picker's "All" ceiling. Cycle-safe;
 *  honors the archived filter. Returns 0 for an empty tree. */
export function maxTreeDepth(index: DagIndex, showArchived: boolean): number {
  let max = 0
  const walk = (parentId: string, depth: number, seen: Set<string>): void => {
    for (const child of renderableChildren(index, parentId, showArchived)) {
      if (seen.has(child.id)) continue
      if (depth > max) max = depth
      seen.add(child.id)
      walk(child.id, depth + 1, seen)
    }
  }
  walk(index.rootId, 1, new Set())
  return max
}

/** Re-root an index without rebuilding it (TE-11: the union index carries
 *  every loaded root's nodes in byId/childrenOf — only rootId steers the
 *  visibility walks). buildIndex's only rootId-dependent step is skipping
 *  the root in childrenOf, and roots have no parent anyway. */
export function rerootIndex(index: DagIndex, rootId: string): DagIndex {
  return index.rootId === rootId ? index : { ...index, rootId }
}

/** All descendant ids of `rootId` (the root itself excluded). Cycle-safe.
 *  Scopes per-tree rollups (canvas scope stats) in the multi-root union. */
export function subtreeIds(index: DagIndex, rootId: string): Set<string> {
  const out = new Set<string>()
  const walk = (pid: string): void => {
    for (const c of index.childrenOf.get(pid) ?? []) {
      if (out.has(c.id)) continue
      out.add(c.id)
      walk(c.id)
    }
  }
  walk(rootId)
  return out
}

/**
 * Normalize an open set against the current tree: drop ids that are not
 * visible containers (collapsed ancestors, archived prunes, deleted nodes).
 * Keeps URL state honest after refreshes. Order is preserved.
 */
export function pruneOpen(
  index: DagIndex,
  open: readonly string[],
  showArchived: boolean,
): string[] {
  const openSet = new Set(open)
  const visible = visibleIds(index, openSet, showArchived)
  return open.filter((id) => visible.has(id) && childCount(index, id) > 0)
}

/**
 * Multi-root pruneOpen (TE-11): an open id survives if it is a visible
 * container under ANY of the given roots — the open set is shared across
 * canvas roots, so a refresh while viewing Workload must not strip a
 * Portfolio expansion. Order is preserved.
 */
export function pruneOpenMulti(
  index: DagIndex,
  rootIds: readonly string[],
  open: readonly string[],
  showArchived: boolean,
): string[] {
  const openSet = new Set(open)
  const keep = new Set<string>()
  for (const rid of rootIds) {
    const visible = visibleIds(rerootIndex(index, rid), openSet, showArchived)
    for (const id of open) {
      if (visible.has(id) && childCount(index, id) > 0) keep.add(id)
    }
  }
  return open.filter((id) => keep.has(id))
}

// ─── Edges ──────────────────────────────────────────────────────────────────

/** A depends_on edge resolved against the visible set. Direction: the
 *  DEPENDENCY (upstream, must finish first) points at the DEPENDENT. */
export interface VisibleEdge {
  /** Stable key for hover state + SVG reconciliation. */
  key: string
  /** Upstream facet id — the dependency (edge target of depends_on). */
  upstreamId: string
  /** Downstream facet id — the dependent (edge source of depends_on). */
  downstreamId: string
  /** Upstream not terminal (done/superseded/canceled) -> the dependent is
   *  blocked. */
  blocking: boolean
  /** TE-16 hide-mode: stands in for a chain through hidden nodes —
   *  rendered dashed. */
  elided?: boolean
}

/**
 * Resolve raw depends_on edges to renderable ones: both endpoints must be
 * visible (edges across box boundaries included — visibility is the only
 * gate). `fromId depends_on toId` means FROM depends on TO, so TO is
 * upstream.
 */
export function visibleEdges(
  index: DagIndex,
  edges: readonly DagEdge[],
  visible: ReadonlySet<string>,
): VisibleEdge[] {
  const out: VisibleEdge[] = []
  const seen = new Set<string>()
  for (const e of edges) {
    if (e.kind !== 'depends_on') continue
    if (!visible.has(e.fromId) || !visible.has(e.toId)) continue
    const key = `${e.toId}->${e.fromId}`
    if (seen.has(key)) continue
    seen.add(key)
    const upstream = index.byId.get(e.toId)
    out.push({
      key,
      upstreamId: e.toId,
      downstreamId: e.fromId,
      blocking: !isTerminalStatus(upstream?.status ?? ''),
    })
  }
  return out
}

/** A relates_to edge with both endpoints visible on the canvas (TE-11).
 *  Undirected decoration: rendered dimmed, no resolution semantics, never
 *  fed to the layout ranker. */
export interface RelatesEdge {
  /** Stable undirected key (`a~b`, ids sorted). */
  key: string
  aId: string
  bId: string
}

/**
 * relates_to edges between visible nodes, deduped per unordered pair.
 * Cross-root relates_to edges qualify exactly when both ends are loaded
 * AND visible on the current canvas tree; with one end outside the visible
 * set there is no geometry to draw against, so they are skipped.
 */
export function visibleRelatesEdges(
  edges: readonly DagEdge[],
  visible: ReadonlySet<string>,
): RelatesEdge[] {
  const out: RelatesEdge[] = []
  const seen = new Set<string>()
  for (const e of edges) {
    if (e.kind !== 'relates_to' || e.fromId === e.toId) continue
    if (!visible.has(e.fromId) || !visible.has(e.toId)) continue
    const [a, b] = e.fromId < e.toId ? [e.fromId, e.toId] : [e.toId, e.fromId]
    const key = `${a}~${b}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ key, aId: a, bId: b })
  }
  return out
}

/**
 * Dependency neighborhood of a node: the node itself plus every visible
 * node it shares a rendered depends_on edge with (either direction).
 * Used for hover highlighting — members get a halo, everything else keeps
 * its full opacity (highlight is additive, never dimming).
 */
export function neighborhood(edges: readonly VisibleEdge[], id: string): Set<string> {
  const out = new Set<string>([id])
  for (const e of edges) {
    if (e.upstreamId === id) out.add(e.downstreamId)
    if (e.downstreamId === id) out.add(e.upstreamId)
  }
  return out
}

/** Edge keys incident to a node — for highlighting strokes on node hover. */
export function incidentEdgeKeys(edges: readonly VisibleEdge[], id: string): Set<string> {
  const out = new Set<string>()
  for (const e of edges) {
    if (e.upstreamId === id || e.downstreamId === id) out.add(e.key)
  }
  return out
}

/**
 * The ancestors that must join `open` for `id` to be visible: every proper
 * ancestor inside the workload subtree (root excluded) that is not already
 * open, in root-first order — appending them to the open list reveals the
 * containment chain top-down. Additive only: never suggests collapsing.
 * Returns [] for unknown ids and for nodes whose chain is fully open.
 * Cycle-safe.
 */
export function ancestorsToReveal(
  index: DagIndex,
  open: ReadonlySet<string>,
  id: string,
): string[] {
  if (!index.byId.has(id)) return []
  const chain: string[] = []
  const seen = new Set<string>([id])
  let pid = index.byId.get(id)!.parentId
  while (pid && pid !== index.rootId && !seen.has(pid) && index.byId.has(pid)) {
    seen.add(pid)
    chain.push(pid)
    pid = index.byId.get(pid)!.parentId
  }
  return chain.reverse().filter((a) => !open.has(a))
}

/**
 * Root-first ancestry chain inside the workload subtree, INCLUDING the node
 * itself, EXCLUDING the Workload root (it's implicit). Returns [] if the id
 * is unknown. Cycle-safe.
 */
export function chainOf(index: DagIndex, id: string): DagNode[] {
  const chain: DagNode[] = []
  const seen = new Set<string>()
  let cur = index.byId.get(id)
  while (cur && !seen.has(cur.id) && cur.id !== index.rootId) {
    seen.add(cur.id)
    chain.push(cur)
    cur = cur.parentId ? index.byId.get(cur.parentId) : undefined
  }
  return chain.reverse()
}
