// TE-23 work-views — the PURE logic behind the filterable work surface that
// replaces the old pending-count inbox.
//
// The old inbox was one tenant-wide pending count. This module turns the same
// tenant-wide grep (now across ALL statuses) into a set of LENSES over the
// work — Decisions / Active / Blocked / Pending — each a pure predicate so the
// reactive store (work-views-store.ts) and the UI stay thin. Mirrors the shape
// of core/spawned.ts: no I/O, no framework, fully bun-testable.
//
// Data facts this encodes (surveyed live against :44107):
//   * There is NO `kind` field on a facet — "spike" is a TAG (meta.tags
//     contains "spike"). `isSpike` reads the tag.
//   * Statuses are free text. Spikes that are still OPEN QUESTIONS sit in
//     {open, partial} or are `active` but not yet terminal.
//   * `meta.needs` ("human") lives in the extensible meta bag, not the
//     declared FacetMeta — read it defensively like spawned.ts#conversationOf.
//   * depends_on direction (see core/dag.ts): `fromId depends_on toId` => TO
//     is the upstream prerequisite; FROM is blocked while TO is non-terminal.

import type { Facet } from '../lib/trak/refs/types'
import { isTerminalStatus, type DagEdge } from './dag'

/** The minimal facet shape every lens predicate works over. Built from the
 *  tenant-wide grep facets (see toWorkItem); flat + framework-free so the
 *  predicates are trivially testable. */
export interface WorkItem {
  id: string
  title: string
  status: string
  parentId: string | null
  tags: string[]
  /** meta.needs verbatim (e.g. "human") — null when absent. */
  needs: string | null
  priority: string | null
  /** meta.urgent (the agent's "look at this" flag) — true when the meta bag
   *  carries `urgent: true`. Read defensively like needs (extensible meta). */
  urgent: boolean
  createdAt: string
  updatedAt: string
}

/** The work lenses, in switcher order. Extensible: add a key here + an entry
 *  in LENS_LABELS and a branch in itemsForLens (or a predicate registry) to
 *  introduce a new criteria filter later. */
export type WorkLens = 'decisions' | 'active' | 'blocked' | 'pending' | 'urgent'

export const WORK_LENSES: readonly WorkLens[] = ['decisions', 'active', 'blocked', 'pending', 'urgent']

export const LENS_LABELS: Record<WorkLens, string> = {
  decisions: 'Decisions',
  active: 'Active',
  blocked: 'Blocked',
  pending: 'Pending',
  urgent: 'Urgent',
}

/** Read `meta.needs` off a facet's loosely-typed meta bag. The generated
 *  FacetMeta only declares priority/tags, so `needs` lives in the extensible
 *  remainder — read it defensively as a string (mirrors conversationOf). */
export function needsOf(facet: Facet): string | null {
  const meta = facet.meta as unknown as Record<string, unknown> | null | undefined
  const v = meta?.['needs']
  return typeof v === 'string' && v.length > 0 ? v : null
}

/** Read `meta.urgent` off a facet's loosely-typed meta bag. The agent's
 *  "look at this" flag lives in the extensible remainder (not declared on
 *  FacetMeta) — read it defensively. Only a literal boolean `true` counts. */
export function urgentOf(facet: Facet): boolean {
  const meta = facet.meta as unknown as Record<string, unknown> | null | undefined
  return meta?.['urgent'] === true
}

/** Project a grep Facet into the flat WorkItem the lenses operate on. */
export function toWorkItem(f: Facet): WorkItem {
  return {
    id: f.id,
    title: f.title,
    status: f.status,
    parentId: f.parentId ?? null,
    tags: f.meta?.tags ?? [],
    needs: needsOf(f),
    priority: f.meta?.priority ?? null,
    urgent: urgentOf(f),
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
  }
}

// ─── Spike / decision semantics ─────────────────────────────────────────────

/** A spike is tagged "spike" (case-insensitive). There is no kind field. */
export function isSpike(item: WorkItem): boolean {
  return item.tags.some((t) => t.toLowerCase() === 'spike')
}

/** An OPEN spike = an unresolved open question: a spike whose status is NOT
 *  terminal (done/superseded/canceled) and NOT a passive shelf state
 *  (pending/ready/archived/idea/candidate). The live "in flight" statuses are
 *  {open, partial, active} — "active-but-unresolved" per the spec. Anything
 *  in a terminal or not-yet-started state is not a live decision. */
const DECISION_STATUSES = new Set(['open', 'partial', 'active'])

export function isOpenSpike(item: WorkItem): boolean {
  if (!isSpike(item)) return false
  return DECISION_STATUSES.has(item.status.toLowerCase())
}

/** Needs YOU: a human is on the hook (`meta.needs == "human"`). */
export function needsHuman(item: WorkItem): boolean {
  return (item.needs ?? '').toLowerCase() === 'human'
}

// ─── Lens predicates ────────────────────────────────────────────────────────

/** Decisions lens: open/partial (active-but-unresolved) spikes = the
 *  open-questions queue. */
export function isDecision(item: WorkItem): boolean {
  return isOpenSpike(item)
}

/** Needs-you sub-filter narrows Decisions to the ones waiting on a human. */
export function needsYou(item: WorkItem): boolean {
  return isDecision(item) && needsHuman(item)
}

/** Active lens: work PICKED UP — status == active. Any kind. */
export function isActive(item: WorkItem): boolean {
  return item.status.toLowerCase() === 'active'
}

/** Pending/Ratify lens: the old ratification queue, status == pending. */
export function isPending(item: WorkItem): boolean {
  return item.status.toLowerCase() === 'pending'
}

/** Priorities that count as urgent on their own (case-insensitive). */
const URGENT_PRIORITIES = new Set(['high', 'critical'])

/** Urgent lens: facets the agent (or anyone) has flagged for attention —
 *  `meta.urgent === true` (primary) OR a high/critical priority. The channel
 *  for "the agent made something to look at". Any kind / status. */
export function isUrgent(item: WorkItem): boolean {
  if (item.urgent) return true
  return URGENT_PRIORITIES.has((item.priority ?? '').toLowerCase())
}

// ─── Blocked lens (needs edges + subtree) ───────────────────────────────────

/** Build a parent → children index over the work set (for subtree walks). */
function childrenIndex(items: readonly WorkItem[]): Map<string | null, WorkItem[]> {
  const idx = new Map<string | null, WorkItem[]>()
  for (const it of items) {
    const arr = idx.get(it.parentId)
    if (arr) arr.push(it)
    else idx.set(it.parentId, [it])
  }
  return idx
}

/** Every descendant of `rootId` within the work set (root excluded).
 *  Cycle-safe. */
export function subtreeOf(
  rootId: string,
  childrenBy: ReadonlyMap<string | null, WorkItem[]>,
): WorkItem[] {
  const out: WorkItem[] = []
  const seen = new Set<string>([rootId])
  const walk = (pid: string): void => {
    for (const c of childrenBy.get(pid) ?? []) {
      if (seen.has(c.id)) continue
      seen.add(c.id)
      out.push(c)
      walk(c.id)
    }
  }
  walk(rootId)
  return out
}

/** Count of open/partial spikes inside `rootId`'s subtree — the readiness
 *  badge's "blocked on N decisions". The root itself is excluded (a node's
 *  badge reflects the questions BENEATH it, not its own spike-ness). */
export function openSpikesInSubtree(rootId: string, items: readonly WorkItem[]): number {
  const childrenBy = childrenIndex(items)
  let n = 0
  for (const it of subtreeOf(rootId, childrenBy)) {
    if (isOpenSpike(it)) n += 1
  }
  return n
}

/** Ids blocked by an OPEN SPIKE somewhere in their subtree: an open/partial
 *  spike descendant blocks every ancestor up to a root. */
export function spikeBlockedIds(items: readonly WorkItem[]): Set<string> {
  const childrenBy = childrenIndex(items)
  // parent lookup for ancestor walks.
  const parentOf = new Map<string, string | null>()
  for (const it of items) parentOf.set(it.id, it.parentId)
  const out = new Set<string>()
  for (const it of items) {
    if (!isOpenSpike(it)) continue
    // mark every proper ancestor as spike-blocked (cycle-safe).
    let pid = it.parentId
    const seen = new Set<string>([it.id])
    while (pid && !seen.has(pid) && parentOf.has(pid)) {
      seen.add(pid)
      out.add(pid)
      pid = parentOf.get(pid) ?? null
    }
  }
  // Keep referenced via childrenBy to avoid an unused warning in callers that
  // pass pre-indexed data; the walk above is parent-based by design.
  void childrenBy
  return out
}

/** Ids blocked by an UNSATISFIED depends_on: a depends_on edge whose target
 *  is not `done`/terminal. Unlike core/dag.ts#blockedIds, a target we cannot
 *  see (outside the work set) is treated as STILL BLOCKING here only when its
 *  status is unknown AND present in `statusOf`; absent targets do not block
 *  (we cannot assert a false block). Active/in-progress deps DO block (only
 *  terminal resolves). */
export function depBlockedIds(
  items: readonly WorkItem[],
  edges: readonly DagEdge[],
): Set<string> {
  const statusOf = new Map<string, string>()
  for (const it of items) statusOf.set(it.id, it.status)
  const out = new Set<string>()
  for (const e of edges) {
    if (e.kind !== 'depends_on' || e.fromId === e.toId) continue
    const targetStatus = statusOf.get(e.toId)
    // Target outside the work set: cannot assert its state -> don't block.
    if (targetStatus === undefined) continue
    if (!isTerminalStatus(targetStatus)) out.add(e.fromId)
  }
  return out
}

/** Blocked lens: blocked by an open spike in the subtree OR an unsatisfied
 *  depends_on. The union of the two block sources. */
export function blockedIds(
  items: readonly WorkItem[],
  edges: readonly DagEdge[],
): Set<string> {
  const out = new Set<string>(spikeBlockedIds(items))
  for (const id of depBlockedIds(items, edges)) out.add(id)
  return out
}

/** The blocked WORK ITEMS (Blocked lens rows), preserving input order.
 *  Terminal/archived items are never surfaced as blocked — a done facet is
 *  not work-in-need-of-unblocking even if a stale edge points at it. */
export function blockedItems(
  items: readonly WorkItem[],
  edges: readonly DagEdge[],
): WorkItem[] {
  const ids = blockedIds(items, edges)
  return items.filter(
    (it) =>
      ids.has(it.id) &&
      !isTerminalStatus(it.status) &&
      it.status.toLowerCase() !== 'archived',
  )
}

// ─── Archived-ancestor hide (TE-30) ─────────────────────────────────────────

/** True when `status` is the archived shelf state (case-insensitive). */
function isArchivedStatus(status: string): boolean {
  return status.toLowerCase() === 'archived'
}

/** Does `id` itself, or any of its `parentId` ancestors, have status
 *  "archived"? Walks the parent chain over `byId` (the tenant-wide set the
 *  store already gathers). Stops at the root (missing parent) and is cycle-safe
 *  (a node already on the walk path is never revisited).
 *
 *  This is BROADER than TE-28's self-archived hide: a facet whose own status is
 *  active/pending/etc. is still hidden when an ANCESTOR is archived. */
export function hasArchivedAncestor(
  id: string,
  byId: ReadonlyMap<string, { parentId: string | null; status: string }>,
): boolean {
  const seen = new Set<string>()
  let cur: string | null = id
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const node = byId.get(cur)
    if (!node) return false // chain leaves the known set — assert nothing
    if (isArchivedStatus(node.status)) return true
    cur = node.parentId
  }
  return false
}

/** The ids to HIDE from every inbox lens: a facet is hidden if it OR any
 *  ancestor (walking `parentId` up to a root) is archived. Pure + cycle-safe;
 *  builds the parentId/status index from the gathered set once. */
export function archivedAncestorHiddenIds(items: readonly WorkItem[]): Set<string> {
  const byId = new Map<string, { parentId: string | null; status: string }>()
  for (const it of items) byId.set(it.id, { parentId: it.parentId, status: it.status })
  const hidden = new Set<string>()
  for (const it of items) {
    if (hasArchivedAncestor(it.id, byId)) hidden.add(it.id)
  }
  return hidden
}

/** Drop every item with an archived ancestor (incl. self) from the work set.
 *  Order-preserving — the inbox store applies this to the gathered set before
 *  any lens predicate runs, so ALL lenses (Decisions/Active/Blocked/Pending/
 *  Urgent) inherit the hide for free. */
export function visibleInbox(items: readonly WorkItem[]): WorkItem[] {
  const hidden = archivedAncestorHiddenIds(items)
  if (hidden.size === 0) return [...items]
  return items.filter((it) => !hidden.has(it.id))
}

// ─── Lens dispatch ──────────────────────────────────────────────────────────

/** The rows for a lens. `decisions` honors the needs-you sub-filter; `blocked`
 *  needs the edges (the others ignore them). Order is preserved from input. */
export function itemsForLens(
  lens: WorkLens,
  items: readonly WorkItem[],
  edges: readonly DagEdge[],
  opts: { needsYou?: boolean } = {},
): WorkItem[] {
  switch (lens) {
    case 'decisions': {
      const pred = opts.needsYou ? needsYou : isDecision
      return items.filter(pred)
    }
    case 'active':
      return items.filter(isActive)
    case 'pending':
      return items.filter(isPending)
    case 'urgent':
      return items.filter(isUrgent)
    case 'blocked':
      return blockedItems(items, edges)
  }
}
