// TE-16: DAG ergonomics — ready/blocked lenses, and filters that can HIDE.
//
// Verbatim user order: "when filtering nodes I want the option to hide them
// from the dag to shrink it. I also want the ability to see just the work
// that is unblocked, the work that is blocked, etc. like linear would show."
//
// Two module-level choices, shared by every surface (canvas, dossier,
// inbox), session-persistent (sessionStorage, NEVER the URL — the deep-link
// contract is untouched):
//
//   * the LENS — one-click Linear-style views over the same graph:
//     Ready (open work whose depends_on targets are all terminal — the
//     dependency frontier), Blocked, Active (in progress), Done, Urgent.
//     Semantics reuse TE-6: blockedIds / TERMINAL_STATUSES via the store's
//     blocked set; statusGroup folds free-text statuses.
//
//   * the FILTER MODE — what happens to filtered-out nodes: 'fade' (the
//     pre-TE-16 behavior — they stay in the layout, dimmed) or 'hide'
//     (they LEAVE the layout; the DAG re-lays-out smaller; dependency
//     chains through hidden nodes render as dashed ELIDED edges).
//
// Why elide rather than drop: an edge A→hidden→B carries real execution
// order — A is still transitively upstream of B. Dropping it would let two
// chained work items read as parallel, which is exactly the lie a
// dependency graph exists to prevent. The dashed style keeps the claim
// honest ("there is a path, not a direct edge").
//
// Framework-free except the SolidJS signal plumbing — the graph helpers
// (collapseThroughHidden, lensIndex) are pure and bun-testable.

import { createSignal, type Accessor } from 'solid-js'
import {
  buildIndex,
  isTerminalStatus,
  isUrgent,
  type DagEdge,
  type DagIndex,
  type DagNode,
} from './dag'
import { statusGroup } from './dossier'
import type { StorageLike } from './dag-depth'

// ─── Lenses ─────────────────────────────────────────────────────────────────

export type DagLensId = 'all' | 'ready' | 'blocked' | 'active' | 'done' | 'urgent'
export type FilterMode = 'fade' | 'hide'

export interface LensDef {
  id: Exclude<DagLensId, 'all'>
  label: string
  glyph: string
  blurb: string
}

export const DAG_LENSES: readonly LensDef[] = [
  {
    id: 'ready',
    label: 'Ready',
    glyph: '▸',
    blurb: 'open work whose dependencies are all resolved — start here',
  },
  {
    id: 'blocked',
    label: 'Blocked',
    glyph: '⊘',
    blurb: 'open work waiting on at least one unresolved dependency',
  },
  { id: 'active', label: 'Active', glyph: '●', blurb: 'work in progress' },
  { id: 'done', label: 'Done', glyph: '✓', blurb: 'completed work' },
  { id: 'urgent', label: 'Urgent', glyph: '⚑', blurb: 'promoted to urgent' },
]

const isArchivedStatus = (s: string): boolean => s.toLowerCase() === 'archived'

/**
 * Does a node pass the lens? `blocked` is the TE-6 resolution set
 * (store.blocked()): ids with at least one OPEN depends_on target.
 *   * ready   — open work (not terminal, not archived) with no open deps
 *   * blocked — open work with open deps
 *   * active  — in progress (statusGroup 'active': active/open/epic)
 *   * done    — completed (statusGroup 'done': done/complete; canceled /
 *               superseded are CLOSED, not done — Linear's distinction)
 *   * urgent  — meta.priority == "urgent" (TE-5)
 */
export function lensPasses(
  lens: DagLensId,
  n: DagNode,
  blocked: ReadonlySet<string>,
): boolean {
  switch (lens) {
    case 'all':
      return true
    case 'ready':
      return !isArchivedStatus(n.status) && !isTerminalStatus(n.status) && !blocked.has(n.id)
    case 'blocked':
      return !isArchivedStatus(n.status) && !isTerminalStatus(n.status) && blocked.has(n.id)
    case 'active':
      return statusGroup(n.status) === 'active'
    case 'done':
      return statusGroup(n.status) === 'done'
    case 'urgent':
      return isUrgent(n.meta)
  }
}

// ─── Session-persistent choices (the dag-depth pattern, generalized) ───────

export function createPersistedChoice<T extends string>(
  storage: StorageLike | null,
  key: string,
  valid: readonly T[],
  dflt: T,
): [Accessor<T>, (v: T) => void] {
  const read = (): T => {
    try {
      const raw = storage?.getItem(key)
      return raw !== null && raw !== undefined && (valid as readonly string[]).includes(raw)
        ? (raw as T)
        : dflt
    } catch {
      return dflt
    }
  }
  const [get, set] = createSignal<T>(read())
  const setAndStore = (v: T): void => {
    set(() => v)
    try {
      storage?.setItem(key, v)
    } catch {
      // Storage refused — the in-memory signal still holds the choice.
    }
  }
  return [get, setAndStore]
}

export const LENS_KEY = 'trak.dag.lens'
export const FILTER_MODE_KEY = 'trak.dag.filter-mode'

const sessionStore = ((): StorageLike | null => {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null
  } catch {
    return null
  }
})()

/** The app-wide lens — one choice per browser session, every surface. */
export const [dagLens, setDagLens] = createPersistedChoice<DagLensId>(
  sessionStore,
  LENS_KEY,
  ['all', 'ready', 'blocked', 'active', 'done', 'urgent'],
  'all',
)

/** Fade (dim in place) vs hide (re-layout smaller) for filtered-out nodes. */
export const [filterMode, setFilterMode] = createPersistedChoice<FilterMode>(
  sessionStore,
  FILTER_MODE_KEY,
  ['fade', 'hide'],
  'fade',
)

/** Click a lens chip: picking the active one again clears back to 'all'. */
export function toggleLens(id: DagLensId): void {
  setDagLens(dagLens() === id ? 'all' : id)
}

// ─── Edge elision through hidden nodes ──────────────────────────────────────

/**
 * Resolve a cohort's edges against a hidden subset:
 *   * edges with BOTH endpoints visible pass through unchanged (all kinds);
 *   * depends_on CHAINS running entirely through hidden nodes collapse to
 *     a dashed elided edge between their visible ends (A→hidden*→B becomes
 *     A→B with `elided: true`) — skipped when a direct A→B already exists;
 *   * other kinds with a hidden endpoint drop (relates/duplicates carry no
 *     execution order to preserve; a blocks edge into a hidden node has no
 *     anchor to draw against).
 *
 * Self-pairs never emit. Cycle-safe. Dedup per visible (from, to) pair.
 */
export function collapseThroughHidden(
  edges: readonly DagEdge[],
  cohort: ReadonlySet<string>,
  hidden: ReadonlySet<string>,
): DagEdge[] {
  const inCohort = (id: string): boolean => cohort.has(id)
  const visible = (id: string): boolean => cohort.has(id) && !hidden.has(id)

  const out: DagEdge[] = []
  const directDep = new Set<string>()
  const seen = new Set<string>()
  // depends_on adjacency within the cohort (dependent → prerequisite).
  const depOut = new Map<string, string[]>()
  for (const e of edges) {
    if (e.fromId === e.toId || !inCohort(e.fromId) || !inCohort(e.toId)) continue
    if (e.kind === 'depends_on') {
      let arr = depOut.get(e.fromId)
      if (!arr) {
        arr = []
        depOut.set(e.fromId, arr)
      }
      arr.push(e.toId)
    }
    if (visible(e.fromId) && visible(e.toId)) {
      const k = `${e.kind}:${e.fromId}|${e.toId}`
      if (seen.has(k)) continue
      seen.add(k)
      if (e.kind === 'depends_on') directDep.add(`${e.fromId}|${e.toId}`)
      out.push(e)
    }
  }

  // From every visible node, walk depends_on into the hidden set; visible
  // nodes reached through ≥1 hidden hop become elided targets.
  for (const [from, firstHops] of depOut) {
    if (!visible(from)) continue
    const reached = new Set<string>()
    const stack = firstHops.filter((t) => hidden.has(t))
    const walked = new Set<string>(stack)
    while (stack.length > 0) {
      const cur = stack.pop()!
      for (const nxt of depOut.get(cur) ?? []) {
        if (visible(nxt)) {
          if (nxt !== from) reached.add(nxt)
        } else if (hidden.has(nxt) && !walked.has(nxt)) {
          walked.add(nxt)
          stack.push(nxt)
        }
      }
    }
    for (const to of reached) {
      if (directDep.has(`${from}|${to}`)) continue
      directDep.add(`${from}|${to}`)
      out.push({ fromId: from, toId: to, kind: 'depends_on', elided: true })
    }
  }
  return out
}

// ─── Lens-filtered index (the canvas hide-mode) ─────────────────────────────

/**
 * Derive a DagIndex containing only nodes that pass `keep`: failing nodes
 * leave the tree entirely and their kept descendants REPARENT to the
 * nearest kept ancestor (the root when none) — "just the unblocked work"
 * yields a small DAG of exactly that, still hanging together as a tree.
 * The root itself always stays (it's the frame, not work). Cycle-safe.
 */
export function lensIndex(
  index: DagIndex,
  keep: (n: DagNode) => boolean,
  edges: readonly DagEdge[] = [],
): DagIndex {
  const nodes: DagNode[] = []
  const rootNode = index.byId.get(index.rootId)
  if (rootNode) nodes.push(rootNode)
  const seen = new Set<string>([index.rootId])
  const walk = (pid: string, keptParent: string): void => {
    for (const c of index.childrenOf.get(pid) ?? []) {
      if (seen.has(c.id)) continue
      seen.add(c.id)
      if (keep(c)) {
        nodes.push(c.parentId === keptParent ? c : { ...c, parentId: keptParent })
        walk(c.id, c.id)
      } else {
        walk(c.id, keptParent)
      }
    }
  }
  walk(index.rootId, index.rootId)
  return buildIndex(nodes, index.rootId, edges)
}

/**
 * The ids to RENDER in a scoped subtree under a keep predicate: nodes that
 * pass, plus containers kept as STRUCTURE because a descendant passes (a
 * hull with passing leaves must still draw). Used by the dossier's All
 * view, where containment is part of the picture — unlike the canvas's
 * lensIndex, ancestors of passing work are retained as hulls.
 */
export function keepWithAncestors(
  ids: ReadonlySet<string>,
  parentOf: ReadonlyMap<string, string>,
  passes: (id: string) => boolean,
): Set<string> {
  const out = new Set<string>()
  for (const id of ids) {
    if (!passes(id)) continue
    let cur: string | undefined = id
    while (cur !== undefined && ids.has(cur) && !out.has(cur)) {
      out.add(cur)
      cur = parentOf.get(cur)
    }
  }
  return out
}
