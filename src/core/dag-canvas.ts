// Pure viewBox math for the shared DAG canvas (TE-29).
//
// The dossier's interactive DAG (Execution + SPAWNED) zooms/pans by mutating
// the <svg> viewBox while the on-screen CSS size stays fixed at the layout's
// natural width/height. All the math here is framework-free and DOM-free so it
// can be unit-tested (bun:test); the <DagCanvas> component owns the signal and
// the pointer/wheel wiring and calls into these helpers.
//
// A ViewBox is {x,y,w,h} in layout (world) units. The "scale" of a view is
// natural / w — how many on-screen px each world px occupies relative to the
// unzoomed layout.

export interface ViewBox {
  x: number
  y: number
  w: number
  h: number
}

export interface Point {
  x: number
  y: number
}

export const ZOOM_MIN = 0.2
export const ZOOM_MAX = 5

// Wheel sensitivity: w *= exp(deltaY * k). A positive deltaY (scroll down)
// grows the viewBox -> zooms OUT; negative zooms in. Bumped from 0.0022 to
// 0.0040 (TE-29) so a single notch / a short trackpad swipe moves the zoom
// noticeably more — the old curve felt sluggish on the embedded panels.
export const WHEEL_K = 0.004

/** Button/keyboard step factor passed to zoomView (one −/+ click). */
export const ZOOM_STEP = 1.25

/** The full-layout viewBox (fit-to-natural). */
export function fitView(natural: { width: number; height: number }): ViewBox {
  return { x: 0, y: 0, w: natural.width, h: natural.height }
}

/** Current zoom scale of a view relative to the natural width. */
export function scaleOf(view: ViewBox, naturalWidth: number): number {
  return view.w > 0 ? naturalWidth / view.w : ZOOM_MAX
}

/** Map a client (screen) point to current viewBox coordinates, given the
 *  <svg>'s on-screen bounding rect. */
export function clientToView(
  view: ViewBox,
  rect: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number,
): Point {
  const fx = rect.width > 0 ? (clientX - rect.left) / rect.width : 0
  const fy = rect.height > 0 ? (clientY - rect.top) / rect.height : 0
  return { x: view.x + fx * view.w, y: view.y + fy * view.h }
}

/** Clamp a candidate {w,h} so its scale stays within [ZOOM_MIN, ZOOM_MAX],
 *  preserving the aspect ratio relative to the view it grew from. */
function clampSize(
  cand: { w: number; h: number },
  fromW: number,
  fromH: number,
  naturalWidth: number,
): { w: number; h: number } {
  let nw = cand.w
  let nh = cand.h
  const scale = naturalWidth / nw
  if (scale < ZOOM_MIN) {
    nw = naturalWidth / ZOOM_MIN
    nh = fromW > 0 ? (nw / fromW) * fromH : nh
  } else if (scale > ZOOM_MAX) {
    nw = naturalWidth / ZOOM_MAX
    nh = fromW > 0 ? (nw / fromW) * fromH : nh
  }
  return { w: nw, h: nh }
}

/**
 * Cursor-anchored wheel zoom: grows/shrinks the viewBox about `focus` (a point
 * already in view coordinates) so that world point stays under the cursor.
 */
export function wheelZoomView(
  view: ViewBox,
  focus: Point,
  deltaY: number,
  naturalWidth: number,
): ViewBox {
  const factor = Math.exp(deltaY * WHEEL_K)
  const { w: nw, h: nh } = clampSize(
    { w: view.w * factor, h: view.h * factor },
    view.w,
    view.h,
    naturalWidth,
  )
  const fx = view.w > 0 ? (focus.x - view.x) / view.w : 0
  const fy = view.h > 0 ? (focus.y - view.y) / view.h : 0
  return { x: focus.x - fx * nw, y: focus.y - fy * nh, w: nw, h: nh }
}

/** Center-anchored step zoom (the −/+ buttons). `factor > 1` zooms out. */
export function zoomView(view: ViewBox, factor: number, naturalWidth: number): ViewBox {
  const cx = view.x + view.w / 2
  const cy = view.y + view.h / 2
  const { w: nw, h: nh } = clampSize(
    { w: view.w * factor, h: view.h * factor },
    view.w,
    view.h,
    naturalWidth,
  )
  return { x: cx - nw / 2, y: cy - nh / 2, w: nw, h: nh }
}

/** Pan by a screen-pixel delta, converting to world units via the on-screen
 *  rect. Dragging right/down moves the content the same way (content follows
 *  the cursor), i.e. the viewBox origin moves opposite the delta. */
export function panView(
  view: ViewBox,
  rect: { width: number; height: number },
  dxPx: number,
  dyPx: number,
): ViewBox {
  const sx = rect.width > 0 ? view.w / rect.width : 1
  const sy = rect.height > 0 ? view.h / rect.height : 1
  return { x: view.x - dxPx * sx, y: view.y - dyPx * sy, w: view.w, h: view.h }
}
