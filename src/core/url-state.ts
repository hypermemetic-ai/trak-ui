// Pure URL <-> view-state contract for trak-ui.
//
// This module is the only place that knows the canonical query-string shape
// of trak's navigable state. URL-3 wires it into the live ScopeStore; no
// component imports from here directly.
//
// Design notes:
//  * Defaults are NEVER serialized — a default state round-trips to "".
//  * Param order is deterministic: scope, view, focal, q, layout. This keeps
//    pasted links visually stable and lets tests do string equality on URLs.
//  * Unknown values for `view` / `layout` fall back to defaults rather than
//    throwing, so a malformed link still renders something sensible.
//  * `scope` is comma-separated facet ids representing the DRILLED frames
//    only; the workspace frame (rootId=null) is always implicit. An empty
//    `scope=` value parses to [].

import type { ViewKind } from './scope-store'
import type { LayoutKind } from './layouts'

export interface UrlState {
  /** Drilled facet ids, deepest last. Workspace is implicit (not encoded). */
  scope: string[]
  view: ViewKind
  focal: string | null
  q: string
  layout: LayoutKind
}

const DEFAULT_VIEW: ViewKind = 'graph'
const DEFAULT_LAYOUT: LayoutKind = 'radial'

const VALID_VIEWS: ReadonlySet<ViewKind> = new Set<ViewKind>([
  'graph',
  'board',
  'list',
  'tree',
  'treemap',
  'flow',
  'inbox',
])

const VALID_LAYOUTS: ReadonlySet<LayoutKind> = new Set<LayoutKind>([
  'tree',
  'radial',
  'force',
])

export function defaultUrlState(): UrlState {
  return {
    scope: [],
    view: DEFAULT_VIEW,
    focal: null,
    q: '',
    layout: DEFAULT_LAYOUT,
  }
}

/**
 * Parse a query string into UrlState. Accepts strings with or without the
 * leading `?`. Missing params fall back to defaults; invalid enum values
 * also fall back rather than throwing.
 */
export function parseUrl(searchString: string): UrlState {
  const state = defaultUrlState()
  if (!searchString) return state

  // URLSearchParams handles both "?a=1" and "a=1".
  const trimmed = searchString.startsWith('?') ? searchString.slice(1) : searchString
  if (!trimmed) return state
  const params = new URLSearchParams(trimmed)

  const rawScope = params.get('scope')
  if (rawScope !== null) {
    state.scope = rawScope
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
  }

  const rawView = params.get('view')
  if (rawView !== null && VALID_VIEWS.has(rawView as ViewKind)) {
    state.view = rawView as ViewKind
  }

  const rawFocal = params.get('focal')
  if (rawFocal !== null && rawFocal.length > 0) {
    state.focal = rawFocal
  }

  const rawQ = params.get('q')
  if (rawQ !== null) {
    state.q = rawQ
  }

  const rawLayout = params.get('layout')
  if (rawLayout !== null && VALID_LAYOUTS.has(rawLayout as LayoutKind)) {
    state.layout = rawLayout as LayoutKind
  }

  return state
}

/**
 * Serialize UrlState to a query string with deterministic param order.
 * Returns "" if every field is at its default value (canonical empty URL).
 * The returned string includes the leading `?` when non-empty.
 */
export function serializeState(state: UrlState): string {
  // Build pairs in canonical order: scope, view, focal, q, layout.
  const parts: [string, string][] = []

  if (state.scope.length > 0) {
    parts.push(['scope', state.scope.join(',')])
  }
  if (state.view !== DEFAULT_VIEW) {
    parts.push(['view', state.view])
  }
  if (state.focal !== null && state.focal.length > 0) {
    parts.push(['focal', state.focal])
  }
  if (state.q.length > 0) {
    parts.push(['q', state.q])
  }
  if (state.layout !== DEFAULT_LAYOUT) {
    parts.push(['layout', state.layout])
  }

  if (parts.length === 0) return ''

  // Build the string manually rather than via URLSearchParams.toString() —
  // URLSearchParams encodes spaces as '+' and commas as '%2C'. The ticket
  // requires `q=hello%20world` (percent-encoded space) and bare commas in
  // `scope=a,b`. encodeURIComponent gives us %20 for spaces and we keep
  // the raw comma separator for scope.
  const encoded = parts.map(([k, v]) => {
    if (k === 'scope') {
      // Encode each segment but keep the comma separator literal.
      const segs = v.split(',').map((s) => encodeURIComponent(s))
      return `${k}=${segs.join(',')}`
    }
    return `${k}=${encodeURIComponent(v)}`
  })
  return '?' + encoded.join('&')
}

export type Transition = 'push' | 'replace' | 'none'

/**
 * Decide which History API method to use for a state transition.
 *
 * Policy (URL-1 epic):
 *   * Identical -> none
 *   * Scope or view changed (in any combination) -> push (primary navigation)
 *   * Focal / q / layout only -> replace (preference, not navigation)
 */
export function classifyTransition(prev: UrlState, next: UrlState): Transition {
  const scopeChanged = !arraysEqual(prev.scope, next.scope)
  const viewChanged = prev.view !== next.view
  const focalChanged = prev.focal !== next.focal
  const qChanged = prev.q !== next.q
  const layoutChanged = prev.layout !== next.layout

  if (!scopeChanged && !viewChanged && !focalChanged && !qChanged && !layoutChanged) {
    return 'none'
  }
  if (scopeChanged || viewChanged) return 'push'
  return 'replace'
}

/**
 * Drill-from-search edge case (URL-1 epic): when the user drills while a
 * query is active, the new history entry pushes the new scope WITHOUT the
 * query. Going back restores the prior scope WITH the query.
 *
 * Returns the next UrlState: scope replaced, q cleared, focal cleared,
 * view + layout preserved.
 */
export function applyDrillFromSearch(prev: UrlState, drilledScope: string[]): UrlState {
  return {
    scope: drilledScope.slice(),
    view: prev.view,
    focal: null,
    q: '',
    layout: prev.layout,
  }
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}
