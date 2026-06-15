// Pure logic for the Dossier document view (TE-8) — the winning design from
// the ten-design bake-off (trak-gallery/designs/01-dossier.html), rebuilt
// idiomatically on this repo's types.
//
// Framework-free and DOM-free — everything here is bun-testable. The
// DossierView component wires these into SolidJS memos.
//
// Owns:
//   * the status → pastel-group mapping (the prototype's design language:
//     #cfe2f3 active / #fff2cc queued / #d9ead3 done / #f4cccc closed)
//   * subtree progress rollup (done / total descendants)
//   * the embedded Execution DAG layout (dagre over a scope's children,
//     every edge kind preserved)
//   * dependency-prose grouping (blocked by / depends on / blocks /
//     needed by / relates / duplicates)
//   * title helpers (codeOf / wrapLabel / shortId)

import dagre from '@dagrejs/dagre'
import { renderableChildren } from './dag'
import type { DagEdge, DagIndex, DagNode } from './dag'
import { packLayout, type Pt } from './layout'

// ─── Status groups (the pastel palette is the spec) ─────────────────────────

export type StatusGroup = 'active' | 'queued' | 'done' | 'closed' | 'partial'

export interface StatusGroupInfo {
  hex: string
  label: string
}

export const STATUS_GROUPS: Record<StatusGroup, StatusGroupInfo> = {
  active: { hex: '#cfe2f3', label: 'Active' },
  queued: { hex: '#fff2cc', label: 'Queued' },
  done: { hex: '#d9ead3', label: 'Done' },
  closed: { hex: '#f4cccc', label: 'Closed' },
  partial: { hex: '#d0e0e3', label: 'Partial' },
}

export const STATUS_GROUP_IDS = Object.keys(STATUS_GROUPS) as StatusGroup[]

// ─── State ladder (TE-22: editable facet state) ─────────────────────────────

/** The canonical, ordered ladder of facet states a user can set from the
 *  status chip. `idea` is the new lowest rung (below `open`): a captured
 *  thought not yet promoted to actionable work. The ladder is the single
 *  source of truth for the editable status dropdown — anything enumerating
 *  selectable states should read from here. */
export const STATE_LADDER = [
  'idea',
  'open',
  'ready',
  'active',
  'in-review',
  'done',
  'archived',
] as const

export type LadderState = (typeof STATE_LADDER)[number]

/** True when `status` is one of the canonical ladder states (case-insensitive). */
export function isLadderState(status: string): status is LadderState {
  return (STATE_LADDER as readonly string[]).includes(status.toLowerCase())
}

/** Free-text status → pastel group. Identical to the prototype's `grp()`
 *  with this repo's statuses folded in (ready = approved-to-start = queued;
 *  idea = pre-actionable, reads as queued; archived reads as closed).
 *  in-review is work in flight (active). Unknown statuses read as queued. */
export function statusGroup(status: string): StatusGroup {
  switch (status.toLowerCase()) {
    case 'active':
    case 'open':
    case 'epic':
    case 'in-review':
    case 'in_review':
      return 'active'
    case 'idea':
    case 'pending':
    case 'new':
    case 'undecided':
    case 'ready':
      return 'queued'
    case 'done':
    case 'complete':
      return 'done'
    case 'canceled':
    case 'cancelled':
    case 'superseded':
    case 'archived':
      return 'closed'
    case 'partial':
      return 'partial'
    default:
      return 'queued'
  }
}

export function statusHex(status: string): string {
  return STATUS_GROUPS[statusGroup(status)].hex
}

// ─── Subtree progress rollup ────────────────────────────────────────────────

export interface SubtreeProgress {
  done: number
  total: number
}

/**
 * done / total over ALL descendants of `id` (the node itself excluded).
 * "done" means the status maps to the done group (done/complete) — closed
 * statuses (canceled/superseded) count in the total but not as done, same
 * as the prototype. Archived nodes hide their entire subtree elsewhere in
 * the app, so they (and their descendants) are excluded here too.
 * Cycle-safe.
 */
export function subtreeProgress(index: DagIndex, id: string): SubtreeProgress {
  let done = 0
  let total = 0
  const seen = new Set<string>([id])
  const walk = (nid: string): void => {
    for (const k of index.childrenOf.get(nid) ?? []) {
      if (seen.has(k.id)) continue
      seen.add(k.id)
      if (k.status.toLowerCase() === 'archived') continue
      total += 1
      if (statusGroup(k.status) === 'done') done += 1
      walk(k.id)
    }
  }
  walk(id)
  return { done, total }
}

// ─── Title helpers ──────────────────────────────────────────────────────────

/** Short display code: the "CODE — long title" prefix when present, else a
 *  truncated title. (Transplanted from the prototype.) */
export function codeOf(title: string): string {
  const m = title.split(' — ')
  if (m.length > 1 && m[0]!.length <= 34) return m[0]!
  return title.length > 30 ? title.slice(0, 28) + '…' : title
}

export const shortId = (id: string): string => id.slice(0, 8)

/** Wrap a label into at most 3 lines of ~`max` chars; the 3rd line carries
 *  the (truncated) remainder. (Transplanted from the prototype.)
 *  Exported so the live physics layout (scope-force.ts) sizes its nodes
 *  identically to layoutScopeDag. */
export function wrapLabel(text: string, max: number): string[] {
  const words = text.split(/\s+/)
  const lines: string[] = []
  let line = ''
  for (let wi = 0; wi < words.length; wi++) {
    const w = words[wi]!
    if ((line + ' ' + w).trim().length > max && line) {
      lines.push(line)
      line = w
    } else {
      line = (line + ' ' + w).trim()
    }
    if (lines.length === 2) {
      const rest = [w, ...words.slice(wi + 1)].join(' ')
      lines.push(rest.length > max ? rest.slice(0, max - 1) + '…' : rest)
      return lines
    }
  }
  if (line) lines.push(line)
  return lines
}

// ─── Intra-scope edges ──────────────────────────────────────────────────────

/**
 * Edges with BOTH endpoints inside the scope (a parent's direct children),
 * self-loops dropped, deduped: relates_to is undirected (one edge per pair),
 * everything else dedupes per (kind, from, to). Every kind is preserved —
 * the embedded DAG renders depends_on / blocks / relates_to / duplicates
 * distinctly.
 */
export function scopeEdges(
  childIds: ReadonlySet<string>,
  edges: readonly DagEdge[],
): DagEdge[] {
  const seen = new Set<string>()
  const out: DagEdge[] = []
  for (const e of edges) {
    if (e.fromId === e.toId) continue
    if (!childIds.has(e.fromId) || !childIds.has(e.toId)) continue
    const key =
      e.kind === 'relates_to'
        ? 'r:' + [e.fromId, e.toId].sort().join('|')
        : `${e.kind}:${e.fromId}|${e.toId}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(e)
  }
  return out
}

// ─── Context scope (TE-10): the parent's execution DAG ──────────────────────

export interface ContextScope {
  /** The current facet's parent (may be the Workload root). */
  parent: DagNode
  /** The parent's renderable children — the current facet's sibling cohort
   *  in TE-6 resolution order. The current facet is ALWAYS included, even
   *  when the archived filter would hide it (you-are-here must exist). */
  siblings: DagNode[]
}

/**
 * The sibling subgraph a facet sits in: its parent plus the parent's direct
 * children (the cohort the facet executes among). Feed `siblings` to
 * layoutScopeDag with the full edge list to get the parent's execution DAG.
 *
 * Returns null when there is no context to show:
 *   * `id` IS the root (the root has no parent — roots skip the section)
 *   * `id` is unknown to the index (deep link outside the loaded subtree)
 *   * the parent is missing/unknown (orphans)
 */
export function contextScope(
  index: DagIndex,
  id: string,
  showArchived: boolean,
): ContextScope | null {
  if (id === index.rootId) return null
  const node = index.byId.get(id)
  if (!node || !node.parentId) return null
  const parent = index.byId.get(node.parentId)
  if (!parent) return null
  let siblings = renderableChildren(index, parent.id, showArchived)
  if (!siblings.some((s) => s.id === id)) siblings = [...siblings, node]
  return { parent, siblings }
}

// ─── Embedded Execution DAG layout (dagre) ──────────────────────────────────

export interface ScopeDagNode {
  id: string
  /** Top-left corner. */
  x: number
  y: number
  w: number
  h: number
  /** Wrapped label lines (codeOf, ≤3 lines). */
  lines: string[]
  /** Nesting depth in the All view (TE-12): 0 = a direct child of the scope.
   *  Absent/0 renders full-size; deeper nodes render a step smaller. */
  depth?: number
}

export interface ScopeDagEdge {
  key: string
  fromId: string
  toId: string
  kind: string
  points: Pt[]
  /** Center of the edge label, when dagre placed one. */
  labelX: number | null
  labelY: number | null
  /** TE-12 All view: a cross-cohort overlay edge (rendered muted). */
  cross?: boolean
  /** TE-16 hide-mode: stands in for a depends_on chain through hidden
   *  nodes — rendered dashed. */
  elided?: boolean
}

/** TE-12 All view: an internal scope rendered as a soft containment hull —
 *  a rounded group rect with a clickable header strip. */
export interface ScopeDagHull {
  id: string
  /** Top-left corner. */
  x: number
  y: number
  w: number
  h: number
  /** Nesting depth (0 = a direct child of the dossier's scope). */
  depth: number
  label: string
}

export interface ScopeDagLayout {
  width: number
  height: number
  nodes: ScopeDagNode[]
  edges: ScopeDagEdge[]
  /** TE-12 All view only: containment hulls, outermost first (paint order). */
  hulls?: ScopeDagHull[]
}

/** TE-16 ("tall over wide"): the width budget loose scope members pack
 *  into. Connected components rank with dagre; everything floats via the
 *  skyline packer instead of one endless dagre rank row. */
export const SCOPE_PACK_AVAIL = 760
const SCOPE_PACK_GAP = 16
const SCOPE_MX = 16
const SCOPE_MY = 18

/**
 * Auto-layout a scope's direct children plus their interdependencies —
 * the prototype's buildDagSVG, returning geometry instead of an SVG string
 * so the component renders it idiomatically. Returns null for a leaf scope.
 *
 * Vertical flow is EXECUTION order (TE-9): rank 0 = the work you start
 * with at the top, dependents below their prerequisites, the completed
 * frontier at the bottom — reading down is reading forward in time.
 * depends_on is stored dependent→prerequisite, so the RANKER gets the
 * reversed pair — and the RENDERED route keeps that direction (TE-20):
 * the path runs prerequisite→dependent, the arrowhead lands on the
 * DEPENDENT, and the edge reads "needed by", traveling WITH the top-down
 * flow toward the next work. Stored semantics are untouched (fromId/toId
 * stay the depends_on pair as trak stores it). `blocks` already points
 * blocker→blocked (execution order) and ranks/renders as stored.
 *
 * TE-16: one dagre graph PER connected component, then components and
 * loose members float via the skyline packer (layout.ts) inside a tall
 * width budget — a cohort of unconnected siblings reads as a compact tall
 * block, never one screen-wide rank row.
 */
export function layoutScopeDag(
  kids: readonly Pick<DagNode, 'id' | 'title'>[],
  edges: readonly DagEdge[],
): ScopeDagLayout | null {
  if (kids.length === 0) return null
  const kidSet = new Set(kids.map((k) => k.id))
  const scoped = scopeEdges(kidSet, edges)

  // ── Member boxes ──────────────────────────────────────────────────────
  const sizeOf = new Map<string, { w: number; h: number }>()
  const linesOf = new Map<string, string[]>()
  for (const k of kids) {
    const lines = wrapLabel(codeOf(k.title), 20)
    const w = Math.max(...lines.map((l) => l.length)) * 6.6 + 26
    sizeOf.set(k.id, { w: Math.max(w, 64), h: lines.length * 14 + 26 })
    linesOf.set(k.id, lines)
  }

  // ── Connected components over the scoped edges ────────────────────────
  const uf = new Map<string, string>(kids.map((k) => [k.id, k.id]))
  const find = (id: string): string => {
    let r = id
    while (uf.get(r) !== r) r = uf.get(r)!
    let cur = id
    while (uf.get(cur) !== r) {
      const next = uf.get(cur)!
      uf.set(cur, r)
      cur = next
    }
    return r
  }
  for (const e of scoped) {
    const ra = find(e.fromId)
    const rb = find(e.toId)
    if (ra !== rb) uf.set(ra, rb)
  }
  const compOf = new Map<string, string[]>()
  for (const k of kids) {
    const r = find(k.id)
    const arr = compOf.get(r) ?? []
    arr.push(k.id)
    compOf.set(r, arr)
  }

  interface Block {
    id: string
    size: { w: number; h: number }
    /** Component-local geometry; null = a single loose card. */
    placed: { nodes: ScopeDagNode[]; edges: ScopeDagEdge[] } | null
  }
  const blocks: Block[] = []
  let seq = 0
  for (const [comp, ids] of compOf) {
    if (ids.length === 1) {
      blocks.push({ id: comp, size: sizeOf.get(ids[0]!)!, placed: null })
      continue
    }
    const idSet = new Set(ids)
    const g = new dagre.graphlib.Graph({ multigraph: true })
    g.setGraph({ rankdir: 'TB', nodesep: 22, ranksep: 48, marginx: 4, marginy: 4, edgesep: 12 })
    g.setDefaultEdgeLabel(() => ({}))
    for (const id of ids) {
      const sz = sizeOf.get(id)!
      g.setNode(id, { width: sz.w, height: sz.h })
    }
    for (const e of scoped) {
      if (!idSet.has(e.fromId)) continue
      const flip = e.kind === 'depends_on'
      g.setEdge(
        flip ? e.toId : e.fromId,
        flip ? e.fromId : e.toId,
        { width: 52, height: 12, labelpos: 'c', e, flip },
        'e' + seq++,
      )
    }
    dagre.layout(g)

    const gi = g.graph() as { width?: number; height?: number }
    const nodes: ScopeDagNode[] = ids.map((id) => {
      const nd = g.node(id) as unknown as { x: number; y: number; width: number; height: number }
      return {
        id,
        x: nd.x - nd.width / 2,
        y: nd.y - nd.height / 2,
        w: nd.width,
        h: nd.height,
        lines: linesOf.get(id) ?? [id],
      }
    })
    const compEdges: ScopeDagEdge[] = g.edges().map((ek) => {
      const ed = g.edge(ek) as unknown as {
        points: Pt[]
        x?: number
        y?: number
        e: DagEdge
        flip: boolean
      }
      const pts = ed.points ?? []
      return {
        key: `${ed.e.kind}:${ed.e.fromId}->${ed.e.toId}#${seq++}`,
        fromId: ed.e.fromId,
        toId: ed.e.toId,
        kind: ed.e.kind,
        // TE-20: flipped (depends_on) routes RENDER as ranked — the path
        // runs prerequisite → dependent, so the marker-end arrowhead
        // points at the next work ("needed by"), with the flow.
        points: pts,
        labelX: ed.x ?? null,
        labelY: ed.y ?? null,
        elided: ed.e.elided === true ? true : undefined,
      }
    })
    blocks.push({
      id: comp,
      size: { w: Math.ceil(gi.width ?? 0), h: Math.ceil(gi.height ?? 0) },
      placed: { nodes, edges: compEdges },
    })
  }

  // ── Pack the blocks; emit absolute geometry ───────────────────────────
  const packed = packLayout(blocks, SCOPE_PACK_GAP, SCOPE_PACK_AVAIL)
  const nodes: ScopeDagNode[] = []
  const outEdges: ScopeDagEdge[] = []
  for (const b of blocks) {
    const origin = packed.pos.get(b.id)!
    const ox = origin.x + SCOPE_MX
    const oy = origin.y + SCOPE_MY
    if (!b.placed) {
      nodes.push({
        id: b.id,
        x: ox,
        y: oy,
        w: b.size.w,
        h: b.size.h,
        lines: linesOf.get(b.id) ?? [b.id],
      })
      continue
    }
    for (const n of b.placed.nodes) nodes.push({ ...n, x: n.x + ox, y: n.y + oy })
    for (const e of b.placed.edges) {
      outEdges.push({
        ...e,
        points: e.points.map((p) => ({ x: p.x + ox, y: p.y + oy })),
        labelX: e.labelX === null ? null : e.labelX + ox,
        labelY: e.labelY === null ? null : e.labelY + oy,
      })
    }
  }

  return {
    width: Math.max(Math.ceil(packed.size.w) + 2 * SCOPE_MX, 80),
    height: Math.max(Math.ceil(packed.size.h) + 2 * SCOPE_MY, 60),
    nodes,
    edges: outEdges,
  }
}

/** Quadratic-smoothed SVG path through dagre's edge points (the prototype's
 *  pathFrom). */
export function smoothPath(points: readonly Pt[]): string {
  if (points.length < 2) return ''
  let d = `M${points[0]!.x},${points[0]!.y}`
  if (points.length === 2) return d + `L${points[1]!.x},${points[1]!.y}`
  for (let i = 1; i < points.length - 1; i++) {
    const mx = (points[i]!.x + points[i + 1]!.x) / 2
    const my = (points[i]!.y + points[i + 1]!.y) / 2
    d += `Q${points[i]!.x},${points[i]!.y} ${mx},${my}`
  }
  const last = points[points.length - 1]!
  d += `L${last.x},${last.y}`
  return d
}

// ─── Dependencies prose grouping ────────────────────────────────────────────

export interface DepRef {
  otherId: string
  /** The other endpoint is not in the loaded Workload subtree. */
  external: boolean
}

export interface DepGroups {
  blockedBy: DepRef[]
  dependsOn: DepRef[]
  blocks: DepRef[]
  neededBy: DepRef[]
  relates: DepRef[]
  duplicates: DepRef[]
}

export function emptyDepGroups(): DepGroups {
  return { blockedBy: [], dependsOn: [], blocks: [], neededBy: [], relates: [], duplicates: [] }
}

/**
 * Group a node's own edges by verb, both directions:
 *   * depends_on out → "depends on", in → "needed by"
 *   * blocks out → "blocks", in → "blocked by"
 *   * relates_to → "relates" (undirected, deduped per other endpoint)
 *   * duplicates / anything else → "duplicates" bucket for duplicates,
 *     relates for unknown kinds (prose stays honest without exploding).
 * `knows` marks refs as external when the endpoint is outside the loaded set.
 */
export function depGroups(
  id: string,
  edges: readonly DagEdge[],
  knows: (otherId: string) => boolean,
): DepGroups {
  const groups = emptyDepGroups()
  const relSeen = new Set<string>()
  for (const e of edges) {
    if (e.fromId !== id && e.toId !== id) continue
    if (e.fromId === e.toId) continue
    const out = e.fromId === id
    const otherId = out ? e.toId : e.fromId
    const ref: DepRef = { otherId, external: !knows(otherId) }
    switch (e.kind) {
      case 'depends_on':
        ;(out ? groups.dependsOn : groups.neededBy).push(ref)
        break
      case 'blocks':
        ;(out ? groups.blocks : groups.blockedBy).push(ref)
        break
      case 'duplicates':
        groups.duplicates.push(ref)
        break
      default: {
        if (relSeen.has(otherId)) break
        relSeen.add(otherId)
        groups.relates.push(ref)
      }
    }
  }
  return groups
}

// ─── Meta display (TE-11: Portfolio entries carry rich meta_extra) ──────────

/** Meta keys with dedicated affordances elsewhere (or pure noise) — never
 *  shown in the generic meta row. Both wire and camelized spellings. */
const META_HIDDEN = new Set([
  'tenant',
  'priority',
  'machine_request',
  'machineRequest',
  'tags',
])

/**
 * Flatten a facet's meta bag into displayable [key, value] pairs: tags
 * first (joined), then scalar entries (string/number/boolean) in stable
 * key order. Null/undefined/empty values and non-scalars are skipped —
 * the row stays a compact line of facts, not a JSON dump.
 */
export function metaEntries(meta: Record<string, unknown>): [string, string][] {
  const out: [string, string][] = []
  const tags = meta['tags']
  if (Array.isArray(tags) && tags.length > 0) {
    out.push(['tags', tags.map((t) => String(t)).join(', ')])
  }
  const keys = Object.keys(meta)
    .filter((k) => !META_HIDDEN.has(k))
    .sort()
  for (const k of keys) {
    const v = meta[k]
    if (v === null || v === undefined) continue
    if (typeof v === 'string') {
      if (v.trim().length === 0) continue
      out.push([k, v])
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out.push([k, String(v)])
    }
  }
  return out
}

export function hasAnyDeps(g: DepGroups): boolean {
  return (
    g.blockedBy.length > 0 ||
    g.dependsOn.length > 0 ||
    g.blocks.length > 0 ||
    g.neededBy.length > 0 ||
    g.relates.length > 0 ||
    g.duplicates.length > 0
  )
}
