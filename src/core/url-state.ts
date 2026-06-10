// Pure URL <-> view-state contract for trak-ui.
//
// This module is the only place that knows the canonical URL shape of trak's
// navigable state. workload-store wires it into the live signals; no
// component imports from here directly.
//
// v4 shape — TWO destinations sharing one query contract:
//
//   /                        the Workload execution DAG (the default)
//   /inbox                   the approval inbox (pending queue)
//   ?sel=<facetId>           selected facet -> side panel (replace)
//   ?open=<id,id,...>        expanded node set, comma-joined, order = the
//                            order boxes were opened (push: expansion is
//                            navigation into a working set)
//   ?hid=<up~down,...>       hidden depends_on edges; each entry is an edge
//                            key with `->` written as `~` so the deep link
//                            stays human-pasteable (replace)
//   ?arch=1                  show archived nodes (dimmed) (replace)
//   ?z=<zoom>                DAG canvas zoom factor, clamped 0.2–2; omitted
//                            at 1 (replace — zoom is a viewing preference)
//
// Design notes:
//  * Defaults are NEVER serialized — the default state round-trips to "/".
//  * Param order is deterministic: sel, open, hid, arch, z. Stable strings
//    let tests do string equality on URLs.
//  * UUIDs are URL-safe, so the open list is joined with literal commas
//    (never percent-encoded) to keep deep links human-pasteable.
//  * The query params are DESTINATION-INDEPENDENT: switching to /inbox keeps
//    the DAG's working set (sel/open/hid/arch) in the URL, so flipping back
//    restores it exactly.
//  * Legacy v2 routes (/b/<id>) and v1 queries (?scope&view&focal) redirect
//    to "/" with a best-effort sel mapping. /inbox — removed in the v3
//    single-view rebuild — is a REAL destination again as of the inbox
//    re-add (facet 9341b8bd).

import { parseZoom, formatZoom, ZOOM_DEFAULT } from './zoom'

export type View = 'dag' | 'inbox'

export interface UrlState {
  /** Which destination is showing: the execution DAG or the approval inbox. */
  view: View
  /** Selected facet id (drives the side panel). */
  sel: string | null
  /** Expanded node ids, in the order they were opened. */
  open: string[]
  /** Hidden depends_on edge keys (`up->down`), in the order hidden. */
  hidden: string[]
  /** Reveal archived nodes/subtrees (dimmed). */
  showArchived: boolean
  /** DAG canvas zoom factor (1 = 100%; clamped to 0.2–2 on parse). */
  zoom: number
}

export function defaultUrlState(): UrlState {
  return { view: 'dag', sel: null, open: [], hidden: [], showArchived: false, zoom: ZOOM_DEFAULT }
}

/**
 * Parse a pathname + query string into UrlState.
 *
 * Accepts search strings with or without the leading `?`. "/inbox" is the
 * approval inbox; every other pathname is the DAG — unknown paths behave
 * like "/". Legacy paths/queries map their old selection notion onto ?sel
 * best-effort:
 *
 *   /b/<facetId>      -> /?sel=<id>   (old scope root becomes the selection)
 *   ?focal=<id>       -> sel=<id>     (v1)
 *   ?scope=a,b,c      -> sel=c        (v1, last scope segment; focal wins)
 *   ?sel=<id>         -> sel=<id>     (v2 param name is unchanged)
 */
export function parseLocation(pathname: string, searchString: string): UrlState {
  const state = defaultUrlState()
  const trimmed = searchString.startsWith('?') ? searchString.slice(1) : searchString
  const params = new URLSearchParams(trimmed)

  // Normalize the pathname: strip trailing slash (but keep "/").
  let path = pathname || '/'
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)

  // The approval inbox destination.
  if (path === '/inbox') state.view = 'inbox'

  // Legacy v2 scope route: /b/<facetId> — the scope root becomes ?sel.
  if (path.startsWith('/b/')) {
    const seg = decodeURIComponent(path.slice('/b/'.length))
    if (seg.length > 0) state.sel = seg
  }

  // Legacy v1 query params (work on any path, like the old shim did).
  const focal = params.get('focal')
  if (focal && focal.length > 0) {
    state.sel = focal
  } else if (params.has('scope')) {
    const ids = (params.get('scope') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
    if (ids.length > 0) state.sel = ids[ids.length - 1]!
  }

  // Canonical v3 params (sel overrides any legacy mapping).
  const rawSel = params.get('sel')
  if (rawSel !== null && rawSel.length > 0) state.sel = rawSel

  const rawOpen = params.get('open')
  if (rawOpen !== null && rawOpen.length > 0) {
    const seen = new Set<string>()
    for (const id of rawOpen.split(',')) {
      const t = id.trim()
      if (t.length > 0 && !seen.has(t)) {
        seen.add(t)
        state.open.push(t)
      }
    }
  }

  const rawHid = params.get('hid')
  if (rawHid !== null && rawHid.length > 0) {
    const seen = new Set<string>()
    for (const entry of rawHid.split(',')) {
      const [up, down] = entry.trim().split('~')
      if (!up || !down) continue
      const key = `${up}->${down}`
      if (seen.has(key)) continue
      seen.add(key)
      state.hidden.push(key)
    }
  }

  if (params.get('arch') === '1') state.showArchived = true

  const z = parseZoom(params.get('z'))
  if (z !== null) state.zoom = z

  return state
}

/**
 * Serialize UrlState to a pathname + query string with deterministic param
 * order (sel, open, hid, arch, z). Defaults are omitted; the default state
 * serializes to "/" (or "/inbox" for the inbox destination).
 */
export function serializeState(state: UrlState): string {
  const base = state.view === 'inbox' ? '/inbox' : '/'
  const parts: string[] = []
  if (state.sel !== null && state.sel.length > 0) {
    parts.push(`sel=${encodeURIComponent(state.sel)}`)
  }
  if (state.open.length > 0) {
    // UUIDs are URL-safe; join with literal commas for pasteable links.
    parts.push(`open=${state.open.map(encodeURIComponent).join(',')}`)
  }
  if (state.hidden.length > 0) {
    // Edge keys are `up->down`; `~` keeps the arrow out of percent-encoding.
    parts.push(`hid=${state.hidden.map((k) => k.replace('->', '~')).join(',')}`)
  }
  if (state.showArchived) {
    parts.push('arch=1')
  }
  if (state.zoom !== ZOOM_DEFAULT) {
    // 2-decimal canonical form keeps deep links clean (z=0.5, never z=0.5000001).
    parts.push(`z=${formatZoom(state.zoom)}`)
  }
  return parts.length === 0 ? base : `${base}?${parts.join('&')}`
}

export type Transition = 'push' | 'replace' | 'none'

/**
 * Decide which History API method to use for a state transition.
 *
 * Policy: switching destinations and expanding/collapsing boxes are the
 * primary navigation — the back button walks destinations and the expansion
 * history.
 *   * Identical -> none
 *   * view changed (DAG <-> Inbox) -> push
 *   * open set changed -> push
 *   * sel / hid / arch / z only -> replace (selection, edge-hiding and zoom
 *     are preferences, not navigation)
 */
export function classifyTransition(prev: UrlState, next: UrlState): Transition {
  const viewChanged = prev.view !== next.view
  const openChanged =
    prev.open.length !== next.open.length ||
    prev.open.some((id, i) => next.open[i] !== id)
  const hiddenChanged =
    prev.hidden.length !== next.hidden.length ||
    prev.hidden.some((k, i) => next.hidden[i] !== k)
  const selChanged = prev.sel !== next.sel
  const archChanged = prev.showArchived !== next.showArchived
  const zoomChanged = prev.zoom !== next.zoom

  if (
    !viewChanged &&
    !openChanged &&
    !hiddenChanged &&
    !selChanged &&
    !archChanged &&
    !zoomChanged
  )
    return 'none'
  if (viewChanged || openChanged) return 'push'
  return 'replace'
}
