// TE-12: the dossier Execution DAG's depth choice — Direct (this scope's
// children only, the DEFAULT) vs All (the full transitive subtree to the
// leaves). Session-local by contract: the choice never enters the URL
// (deep links are unaffected) and dies with the browser session. Backed by
// sessionStorage so an in-tab reload keeps it; the module-level singleton
// keeps it across dossier mounts within the SPA.

import { createSignal, type Accessor } from 'solid-js'

// 'physics' lays out the SAME direct-children cohort 'direct' uses, but with a
// LIVE force simulation (scope-force.ts) instead of dagre.
export type DagDepth = 'direct' | 'all' | 'physics'

export const DAG_DEPTH_KEY = 'trak.dossier.dag-depth'

/** The slice of Storage we use (injectable for tests / SSR-safety). */
export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** Read the stored choice; the literal 'all'/'physics' map through, anything
 *  else (missing key, junk, throwing storage) is the Direct default. */
export function readStoredDepth(storage: StorageLike | null): DagDepth {
  try {
    const v = storage?.getItem(DAG_DEPTH_KEY)
    return v === 'all' || v === 'physics' ? v : 'direct'
  } catch {
    return 'direct'
  }
}

export function createDagDepth(
  storage: StorageLike | null,
): [Accessor<DagDepth>, (d: DagDepth) => void] {
  const [depth, setDepth] = createSignal<DagDepth>(readStoredDepth(storage))
  const set = (d: DagDepth): void => {
    setDepth(d)
    try {
      storage?.setItem(DAG_DEPTH_KEY, d)
    } catch {
      // Storage refused (private mode, quota) — the in-memory signal still
      // holds the choice for this SPA session.
    }
  }
  return [depth, set]
}

const sessionStore = ((): StorageLike | null => {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null
  } catch {
    return null
  }
})()

/** The app-wide singleton — one choice per browser session. */
export const [dagDepth, setDagDepth] = createDagDepth(sessionStore)
