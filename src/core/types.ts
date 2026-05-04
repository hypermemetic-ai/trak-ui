// Core types — re-exports of generated trak types plus app-level shapes.
//
// The rule: framework-agnostic. No SolidJS imports. These types must be
// usable from any binding (Solid, React, Svelte, terminal, tests).

export type * from '../lib/trak/refs/types'
export type * from '../lib/trak/types'

import type { Facet } from '../lib/trak/refs/types'

/** A node in the rendered facet tree (computed from Facet[] + expanded set). */
export interface FacetTreeNode {
  id: string
  title: string
  status: string
  depth: number
  expanded: boolean
  childCount: number
  children: FacetTreeNode[]
}

/** Lightweight view-model used in caches and breadcrumbs. */
export interface FacetSummary {
  id: string
  title: string
  status: string
  childCount: number
  depth: number
}

export interface BreadcrumbEntry {
  id: string
  title: string
}

export interface UserInfo {
  id: string
  username: string
  displayName?: string | null
  tenant?: string | null
  roles?: string[]
}

/** Helper to coerce a Facet → FacetSummary for caches. */
export function summarize(f: Facet, depth = 0, childCount = 0): FacetSummary {
  return {
    id: f.id,
    title: f.title,
    status: f.status,
    depth,
    childCount,
  }
}
