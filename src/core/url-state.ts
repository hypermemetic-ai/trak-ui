// Pure URL <-> view-state contract for trak-ui.
//
// This module is the only place that knows the canonical URL shape of trak's
// navigable state. workload-store wires it into the live signals; no
// component imports from here directly.
//
// v5 shape — THREE destinations sharing one query contract. The Dossier
// (TE-8, the bake-off winner) is the PRIMARY destination and the default:
//
//   /                        the Workload root's dossier (the default)
//   /f/<facetId>             a facet's dossier (per-facet document page)
//   /dag                     the execution DAG canvas (Workload by default)
//   /inbox                   the approval inbox (pending queue)
//   ?root=<facetId>          DAG canvas tree root (TE-11 root picker);
//                            omitted for the Workload default (push:
//                            switching trees is navigation)
//   ?sel=<facetId>           selected facet -> DAG side panel (replace)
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
//  * The query params are DESTINATION-INDEPENDENT: switching to /inbox or a
//    dossier keeps the DAG's working set (sel/open/hid/arch/z) in the URL,
//    so flipping back restores it exactly.
//  * Legacy v2 routes (/b/<id>) and v1 queries (?scope&view&focal) carried
//    a CANVAS selection — they map to the /dag destination with ?sel so the
//    old links keep meaning what they meant. /inbox — removed in the v3
//    single-view rebuild — is a REAL destination again as of the inbox
//    re-add (facet 9341b8bd).

import { parseZoom, formatZoom, ZOOM_DEFAULT } from './zoom'

export type View = 'dossier' | 'dag' | 'inbox'

export interface UrlState {
  /** Which destination is showing: the dossier (primary), the execution DAG
   *  canvas, or the approval inbox. */
  view: View
  /** Dossier facet id (/f/<id>); null = the Workload root's dossier. */
  doc: string | null
  /** DAG canvas tree root (TE-11); null = the Workload root (default). */
  root: string | null
  /** Selected facet id (drives the DAG side panel). */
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
  return {
    view: 'dossier',
    doc: null,
    root: null,
    sel: null,
    open: [],
    hidden: [],
    showArchived: false,
    zoom: ZOOM_DEFAULT,
  }
}

/**
 * Parse a pathname + query string into UrlState.
 *
 * Accepts search strings with or without the leading `?`. "/dag" is the
 * execution-DAG canvas, "/inbox" the approval inbox, "/f/<id>" a facet's
 * dossier; every other pathname is the Workload dossier — unknown paths
 * behave like "/". Legacy paths/queries carried a CANVAS selection, so
 * they land on the /dag destination with ?sel best-effort:
 *
 *   /b/<facetId>      -> /dag?sel=<id> (old scope root becomes the selection)
 *   ?focal=<id>       -> /dag, sel=<id>  (v1)
 *   ?scope=a,b,c      -> /dag, sel=c     (v1, last scope segment; focal wins)
 *   ?sel=<id>         -> sel=<id>        (v2+ param name is unchanged)
 */
export function parseLocation(pathname: string, searchString: string): UrlState {
  const state = defaultUrlState()
  const trimmed = searchString.startsWith('?') ? searchString.slice(1) : searchString
  const params = new URLSearchParams(trimmed)

  // Normalize the pathname: strip trailing slash (but keep "/").
  let path = pathname || '/'
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)

  // Destinations.
  if (path === '/inbox') state.view = 'inbox'
  if (path === '/dag') state.view = 'dag'
  if (path.startsWith('/f/')) {
    const seg = decodeURIComponent(path.slice('/f/'.length))
    if (seg.length > 0) {
      state.view = 'dossier'
      state.doc = seg
    }
  }

  // Legacy v2 scope route: /b/<facetId> — the scope root becomes a canvas
  // selection (the old "/" destination IS today's /dag).
  if (path.startsWith('/b/')) {
    const seg = decodeURIComponent(path.slice('/b/'.length))
    if (seg.length > 0) {
      state.view = 'dag'
      state.sel = seg
    }
  }

  // Legacy v1 query params — these deep-linked the canvas. They only steer
  // the destination when the path didn't already choose one.
  const pathChoseDest =
    path === '/inbox' || path === '/dag' || path.startsWith('/f/') || path.startsWith('/b/')
  const focal = params.get('focal')
  if (focal && focal.length > 0) {
    if (!pathChoseDest) state.view = 'dag'
    state.sel = focal
  } else if (params.has('scope')) {
    const ids = (params.get('scope') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
    if (ids.length > 0) {
      if (!pathChoseDest) state.view = 'dag'
      state.sel = ids[ids.length - 1]!
    }
  }

  // Canvas tree root (TE-11) — destination-independent like the rest of
  // the working-set params, so a dossier round-trip keeps the canvas tree.
  const rawRoot = params.get('root')
  if (rawRoot !== null && rawRoot.length > 0) state.root = rawRoot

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
 * order (root, sel, open, hid, arch, z). Defaults are omitted; the default state
 * serializes to "/" (the Workload dossier). Destinations: "/f/<id>" for a
 * facet dossier, "/dag" for the canvas, "/inbox" for the inbox.
 */
export function serializeState(state: UrlState): string {
  const base =
    state.view === 'inbox'
      ? '/inbox'
      : state.view === 'dag'
        ? '/dag'
        : state.doc
          ? `/f/${encodeURIComponent(state.doc)}`
          : '/'
  const parts: string[] = []
  if (state.root !== null && state.root.length > 0) {
    parts.push(`root=${encodeURIComponent(state.root)}`)
  }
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
 * Policy: switching destinations, descending between dossiers, and
 * expanding/collapsing boxes are the primary navigation — the back button
 * walks destinations, the dossier trail, and the expansion history.
 *   * Identical -> none
 *   * view changed (Dossier <-> DAG <-> Inbox) -> push
 *   * doc changed (dossier descent / crumbs) -> push
 *   * canvas root changed (TE-11 root picker) -> push (switching trees)
 *   * open set changed -> push
 *   * sel / hid / arch / z only -> replace (selection, edge-hiding and zoom
 *     are preferences, not navigation)
 */
export function classifyTransition(prev: UrlState, next: UrlState): Transition {
  const viewChanged = prev.view !== next.view
  const docChanged = prev.doc !== next.doc
  const rootChanged = prev.root !== next.root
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
    !docChanged &&
    !rootChanged &&
    !openChanged &&
    !hiddenChanged &&
    !selChanged &&
    !archChanged &&
    !zoomChanged
  )
    return 'none'
  if (viewChanged || docChanged || rootChanged || openChanged) return 'push'
  return 'replace'
}
