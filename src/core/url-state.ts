// Pure URL <-> view-state contract for trak-ui.
//
// This module is the only place that knows the canonical URL shape of trak's
// navigable state. scope-store wires it into the live signals; no component
// imports from here directly.
//
// Nav-consolidation (v2) shape — two destinations plus query params:
//
//   /inbox                  approval inbox (DEFAULT landing)
//   /b                      Browse at the workspace root
//   /b/<facetId>            Browse scoped to a facet
//   ?lens=graph|board|map   Browse lens (default: outline; replace)
//   ?sel=<facetId>          selected facet -> detail panel (replace)
//   ?tab=children|deps      detail-panel tab (default: body; replace)
//   ?q=<query>              Browse scoped search (replace)
//   ?layout=tree|force      graph-lens layout (default: radial; replace)
//
// Design notes:
//  * Defaults are NEVER serialized — the default state round-trips to "/inbox".
//  * Param order is deterministic: lens, sel, tab, q, layout. This keeps
//    pasted links visually stable and lets tests do string equality on URLs.
//  * Unknown values for `lens` / `layout` fall back to defaults rather than
//    throwing, so a malformed link still renders something sensible.
//  * Legacy v1 URLs (`/?scope=a,b&view=flow&focal=x`) are migrated by
//    parseLocation — see migrateLegacy below for the mapping.

import type { LayoutKind } from './layouts'

/** Top-level destination. Everything authed is one of these two. */
export type Dest = 'inbox' | 'browse'

/** Browse lenses — secondary visualizations of the current scope. */
export type LensKind = 'outline' | 'graph' | 'board' | 'map'

/** Detail-panel tabs. Sticky across selection changes; URL-synced as ?tab=. */
export type DetailTab = 'body' | 'children' | 'deps'

export interface UrlState {
  dest: Dest
  /** Browse scope root facet id; null = workspace. Always null for inbox. */
  facetId: string | null
  lens: LensKind
  /** Selected facet id (drives the detail panel). */
  sel: string | null
  /** Active detail-panel tab (both destinations share the panel). */
  tab: DetailTab
  /** Browse scoped-search query. */
  q: string
  layout: LayoutKind
}

const DEFAULT_LENS: LensKind = 'outline'
const DEFAULT_LAYOUT: LayoutKind = 'radial'
const DEFAULT_TAB: DetailTab = 'body'

const VALID_LENSES: ReadonlySet<LensKind> = new Set<LensKind>([
  'outline',
  'graph',
  'board',
  'map',
])

const VALID_LAYOUTS: ReadonlySet<LayoutKind> = new Set<LayoutKind>([
  'tree',
  'radial',
  'force',
])

const VALID_TABS: ReadonlySet<DetailTab> = new Set<DetailTab>([
  'body',
  'children',
  'deps',
])

/** Legacy `view=` values -> v2 lens. (inbox/flow handled separately.) */
const LEGACY_VIEW_TO_LENS: Record<string, LensKind> = {
  graph: 'graph',
  board: 'board',
  list: 'outline',
  tree: 'outline',
  treemap: 'map',
  flow: 'outline', // flow became the detail panel's deps tab
}

export function defaultUrlState(): UrlState {
  return {
    dest: 'inbox',
    facetId: null,
    lens: DEFAULT_LENS,
    sel: null,
    tab: DEFAULT_TAB,
    q: '',
    layout: DEFAULT_LAYOUT,
  }
}

/**
 * Parse a pathname + query string into UrlState.
 *
 * Accepts search strings with or without the leading `?`. Missing params
 * fall back to defaults; invalid enum values also fall back rather than
 * throwing. Unknown pathnames behave like `/` (the default landing) —
 * unless the query carries legacy v1 params, in which case the old state
 * is migrated (see migrateLegacy).
 */
export function parseLocation(pathname: string, searchString: string): UrlState {
  const state = defaultUrlState()
  const trimmed = searchString.startsWith('?') ? searchString.slice(1) : searchString
  const params = new URLSearchParams(trimmed)

  // Normalize the pathname: strip trailing slash (but keep "/").
  let path = pathname || '/'
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)

  if (path === '/inbox') {
    state.dest = 'inbox'
  } else if (path === '/b' || path.startsWith('/b/')) {
    state.dest = 'browse'
    if (path.startsWith('/b/')) {
      const seg = decodeURIComponent(path.slice('/b/'.length))
      if (seg.length > 0) state.facetId = seg
    }
  } else {
    // "/" (or anything unknown): legacy-v1 redirect shim, else default landing.
    if (params.has('scope') || params.has('view') || params.has('focal')) {
      return migrateLegacy(params)
    }
    return state // default: /inbox
  }

  const rawLens = params.get('lens')
  if (rawLens !== null && VALID_LENSES.has(rawLens as LensKind)) {
    state.lens = rawLens as LensKind
  }

  const rawSel = params.get('sel')
  if (rawSel !== null && rawSel.length > 0) {
    state.sel = rawSel
  }

  const rawTab = params.get('tab')
  if (rawTab !== null && VALID_TABS.has(rawTab as DetailTab)) {
    state.tab = rawTab as DetailTab
  }

  const rawQ = params.get('q')
  if (rawQ !== null && state.dest === 'browse') {
    state.q = rawQ
  }

  const rawLayout = params.get('layout')
  if (rawLayout !== null && VALID_LAYOUTS.has(rawLayout as LayoutKind)) {
    state.layout = rawLayout as LayoutKind
  }

  return state
}

/**
 * Migrate a legacy v1 query (`scope`, `view`, `focal`, `q`, `layout`) to the
 * v2 state. Mapping:
 *   view=inbox            -> /inbox
 *   any other view        -> /b/<last scope id> with the lens mapped
 *                            (list/tree -> outline, treemap -> map,
 *                             flow -> outline + sel=focal)
 *   focal=<id>            -> sel=<id>
 *   q / layout            -> preserved
 */
function migrateLegacy(params: URLSearchParams): UrlState {
  const state = defaultUrlState()
  const view = params.get('view') ?? 'graph'

  if (view === 'inbox') {
    state.dest = 'inbox'
    return state
  }

  state.dest = 'browse'

  const rawScope = params.get('scope')
  if (rawScope) {
    const ids = rawScope
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
    state.facetId = ids.length > 0 ? ids[ids.length - 1]! : null
  }

  state.lens = LEGACY_VIEW_TO_LENS[view] ?? DEFAULT_LENS

  const focal = params.get('focal')
  if (focal && focal.length > 0) state.sel = focal

  const q = params.get('q')
  if (q !== null) state.q = q

  const layout = params.get('layout')
  if (layout !== null && VALID_LAYOUTS.has(layout as LayoutKind)) {
    state.layout = layout as LayoutKind
  }

  return state
}

/**
 * Serialize UrlState to a pathname + query string with deterministic param
 * order (lens, sel, tab, q, layout). Defaults are omitted; the default state
 * serializes to "/inbox".
 */
export function serializeState(state: UrlState): string {
  const path =
    state.dest === 'inbox'
      ? '/inbox'
      : state.facetId
        ? `/b/${encodeURIComponent(state.facetId)}`
        : '/b'

  const parts: [string, string][] = []
  if (state.dest === 'browse' && state.lens !== DEFAULT_LENS) {
    parts.push(['lens', state.lens])
  }
  if (state.sel !== null && state.sel.length > 0) {
    parts.push(['sel', state.sel])
  }
  if (state.tab !== DEFAULT_TAB) {
    parts.push(['tab', state.tab])
  }
  if (state.dest === 'browse' && state.q.length > 0) {
    parts.push(['q', state.q])
  }
  if (state.dest === 'browse' && state.layout !== DEFAULT_LAYOUT) {
    parts.push(['layout', state.layout])
  }

  if (parts.length === 0) return path

  // Build the string manually rather than via URLSearchParams.toString() —
  // URLSearchParams encodes spaces as '+'; we want %20 (and stable output
  // for string-equality assertions in tests).
  const encoded = parts.map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
  return `${path}?${encoded.join('&')}`
}

export type Transition = 'push' | 'replace' | 'none'

/**
 * Decide which History API method to use for a state transition.
 *
 * Policy (nav-consolidation):
 *   * Identical -> none
 *   * Destination or Browse scope changed -> push (primary navigation)
 *   * Lens / sel / tab / q / layout only -> replace (preference, not navigation)
 */
export function classifyTransition(prev: UrlState, next: UrlState): Transition {
  const destChanged = prev.dest !== next.dest
  const scopeChanged = prev.facetId !== next.facetId
  const lensChanged = prev.lens !== next.lens
  const selChanged = prev.sel !== next.sel
  const tabChanged = prev.tab !== next.tab
  const qChanged = prev.q !== next.q
  const layoutChanged = prev.layout !== next.layout

  if (
    !destChanged &&
    !scopeChanged &&
    !lensChanged &&
    !selChanged &&
    !tabChanged &&
    !qChanged &&
    !layoutChanged
  ) {
    return 'none'
  }
  if (destChanged || scopeChanged) return 'push'
  return 'replace'
}

/**
 * Drill-from-search edge case (URL-1 epic, carried into v2): when the user
 * drills while a query is active, the new history entry pushes the new scope
 * WITHOUT the query. Going back restores the prior scope WITH the query.
 *
 * Returns the next UrlState: scope replaced, q cleared, sel cleared,
 * lens + tab + layout preserved, dest forced to browse.
 */
export function applyDrillFromSearch(prev: UrlState, facetId: string | null): UrlState {
  return {
    dest: 'browse',
    facetId,
    lens: prev.lens,
    sel: null,
    tab: prev.tab,
    q: '',
    layout: prev.layout,
  }
}
