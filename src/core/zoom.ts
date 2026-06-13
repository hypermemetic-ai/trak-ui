// Pure zoom math for the DAG canvas (TE-1 zoom chrome).
//
// The canvas zooms by scaling `.dag-root-row` with a CSS transform
// (transform-origin 0 0) inside a sizing box that carries the SCALED
// dimensions, so the scroll container's scrollable area always matches the
// visual content. Layout math everywhere else stays in WORLD coordinates
// (offsetWidth/offsetHeight are transform-free); only code that consumes
// getBoundingClientRect — which returns VISUAL (scaled) rects — must
// normalize by the zoom factor (see toWorld + core/flip.ts).
//
// Framework-free and DOM-free — bun-testable.

// 0.05 (5%) lets a big DAG — the 100+-node Workload — frame whole at a
// glance; cards shrink toward dots but the *shape* is the point of zooming
// out. (Was 0.2, which couldn't frame the full graph.)
export const ZOOM_MIN = 0.05
export const ZOOM_MAX = 2
export const ZOOM_DEFAULT = 1

/** Button/keyboard step factor (one click of − / +). */
export const ZOOM_STEP = 1.25

/** Wheel sensitivity: zoom *= exp(-deltaY * k). Trackpad pinches emit many
 *  small ctrl-wheel deltas, so the curve stays smooth; a notched mouse wheel
 *  (deltaY ~±100) steps ~25% per notch. */
const WHEEL_K = 0.0022

export function clampZoom(z: number): number {
  if (Number.isNaN(z) || z <= 0) return ZOOM_DEFAULT
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z))
}

/** Next zoom for a ctrl/cmd-wheel (or pinch) delta. */
export function wheelZoom(current: number, deltaY: number): number {
  return clampZoom(current * Math.exp(-deltaY * WHEEL_K))
}

/** Visual (gBCR) delta -> world delta under a scaled ancestor. A transform
 *  applied INSIDE the scaled space moves an element `v * zoom` visual px per
 *  world px, so FLIP inversions must divide measured deltas by the zoom. */
export function toWorld(visual: number, zoom: number): number {
  return zoom === 1 ? visual : visual / zoom
}

export interface ZoomPoint {
  /** Pointer position relative to the scroll container's top-left, px. */
  x: number
  y: number
}

export interface ScrollPos {
  left: number
  top: number
}

/**
 * Cursor-anchored zoom: scroll offsets that keep the world point under the
 * pointer stationary across a zoom change. `pad` is the canvas padding (the
 * world origin's offset inside the scroll content).
 *
 *   world = (scroll + pointer - pad) / zoom        (invariant)
 *   scroll' = world * zoom' + pad - pointer
 */
export function zoomAtPoint(args: {
  zoom: number
  nextZoom: number
  point: ZoomPoint
  scroll: ScrollPos
  pad: number
}): ScrollPos {
  const { zoom, nextZoom, point, scroll, pad } = args
  const wx = (scroll.left + point.x - pad) / zoom
  const wy = (scroll.top + point.y - pad) / zoom
  return {
    left: Math.max(0, wx * nextZoom + pad - point.x),
    top: Math.max(0, wy * nextZoom + pad - point.y),
  }
}

/** Zoom-to-fit: the largest zoom (capped at 100% — fitting never blows a
 *  small graph up past natural size) that frames the whole content box
 *  inside the viewport budget. Degenerate content fits at 100%. */
export function fitZoom(
  content: { w: number; h: number },
  viewport: { w: number; h: number },
): number {
  if (content.w <= 0 || content.h <= 0) return ZOOM_DEFAULT
  return clampZoom(Math.min(viewport.w / content.w, viewport.h / content.h, 1))
}

/** Canonical URL/display form: 2 decimals, no trailing zeros ("0.5", "1.25"). */
export function formatZoom(z: number): string {
  return String(Math.round(z * 100) / 100)
}

/** Parse a ?z= value; null when absent/invalid/default. */
export function parseZoom(raw: string | null): number | null {
  if (raw === null || raw.length === 0) return null
  const z = Number(raw)
  if (!Number.isFinite(z) || z <= 0) return null
  const clamped = clampZoom(z)
  return clamped === ZOOM_DEFAULT ? null : clamped
}
