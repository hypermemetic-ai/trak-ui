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

// ─── Index building ─────────────────────────────────────────────────────────

export function buildIndex(nodes: readonly DagNode[], rootId: string): DagIndex {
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
  for (const arr of childrenOf.values()) {
    arr.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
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
  /** Upstream not done -> the dependent is blocked. */
  blocking: boolean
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
    const upStatus = upstream?.status.toLowerCase() ?? ''
    out.push({
      key,
      upstreamId: e.toId,
      downstreamId: e.fromId,
      blocking: upStatus !== 'done',
    })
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
