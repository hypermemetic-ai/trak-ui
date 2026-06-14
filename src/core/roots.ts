// Pure root-discovery logic (TE-11: the app shows everything).
//
// trak's facet.list (no parent) returns one summary per ROOT facet. The app
// loads every NON-ARCHIVED root: Workload (the execution tree, always first
// and eagerly loaded), and any other live root (the Plexus spec registry,
// the Portfolio, future roots) lazily. Archived roots stay excluded — the
// existing show-archived affordance governs archived NODES inside loaded
// trees, not dead root trees.
//
// Framework-free and DOM-free — bun-testable. The workload-store wires
// these into the boot/refresh path.

/** One root facet as reported by facet.list (summaries carry no meta). */
export interface RootSummary {
  id: string
  title: string
  status: string
  /** Direct-child count from the list summary — the navigator/strip count
   *  before the root's subtree is loaded. */
  childCount: number
}

/** Non-archived roots only. Status is free text server-side; "archived" is
 *  the one lifecycle value that means "excluded by default". */
export function liveRoots(all: readonly RootSummary[]): RootSummary[] {
  return all.filter((r) => r.status.toLowerCase() !== 'archived')
}

/**
 * Identify the home root among the live roots: prefer the root titled
 * "Workload" (prefix match — the title may grow a suffix). Never hardcoded;
 * the VITE_WORKLOAD_ROOT env override is handled by the caller.
 *
 * TE-21: when no live root is titled "Workload" (e.g. Workload archived),
 * fall back to a sensible live root — the first of orderRoots, else the
 * first live root — instead of returning null. The Workload-title
 * preference stays first, so there is no regression when Workload is live.
 * Only a complete absence of live roots yields null.
 */
export function pickWorkloadRootId(live: readonly RootSummary[]): string | null {
  const exact = live.find((r) => r.title === 'Workload')
  if (exact) return exact.id
  const prefixed = live.find((r) => r.title.startsWith('Workload'))?.id
  if (prefixed) return prefixed
  // No Workload root at all — pick a live home root so the app still opens.
  // orderRoots(live, null) is just live in stable title order; its head is
  // the lowest-titled live root, which is a stable, deterministic choice.
  return orderRoots(live, null)[0]?.id ?? null
}

/** Workload first (it is the execution tree and the home dossier), the
 *  rest in stable title order. Roots not containing the workload id pass
 *  through title-ordered. */
export function orderRoots(
  live: readonly RootSummary[],
  workloadId: string | null,
): RootSummary[] {
  const head = live.filter((r) => r.id === workloadId)
  const rest = [...live.filter((r) => r.id !== workloadId)].sort((a, b) =>
    a.title.localeCompare(b.title),
  )
  return [...head, ...rest]
}
