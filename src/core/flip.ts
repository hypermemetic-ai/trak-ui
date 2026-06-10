// FLIP-style reflow animation for the DAG's nested-box layout.
//
// SolidJS applies signal-driven DOM updates synchronously, which makes the
// classic First-Last-Invert-Play dance trivial:
//
//   1. measure every [data-flip-id] rect            (First)
//   2. run the mutation (expand/collapse signal)    (Last — DOM is updated
//      synchronously by Solid before mutate() returns)
//   3. transform surviving elements back to where they were (Invert)
//   4. release the transform on the next frame      (Play — CSS transition
//      carries them to their new home)
//
// Nesting: boxes contain cards which contain boxes… a translated ancestor
// already carries its descendants visually, so each descendant only applies
// its OWN delta minus the total delta of its nearest FLIP'd ancestor
// (document order guarantees ancestors are processed first).
//
// Entering elements (a box materializing) are handled by a CSS keyframe
// animation (`dag-pop`) that runs automatically on insertion; this module
// only animates survivors. Exiting elements are removed instantly — the
// surviving siblings sliding into the freed space carries the collapse
// motion.
//
// Zoom: getBoundingClientRect returns VISUAL rects — under the canvas's
// scale(z) transform every measured delta is z× the world delta. The
// inverted translate() is applied INSIDE the scaled space (world px), so
// deltas are normalized by `zoom` (core/zoom.ts toWorld) before inverting;
// otherwise every FLIP at zoom≠1 would over/undershoot by 1/z.

import { toWorld } from './zoom'

export const FLIP_DURATION_MS = 320

const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)'

interface Delta {
  dx: number
  dy: number
}

/**
 * Run `mutate` (a synchronous Solid signal update that changes layout) and
 * FLIP-animate every element carrying data-flip-id that survives the change.
 * `zoom` is the canvas scale factor in effect (visual-rect deltas are
 * divided by it — see the header note).
 */
export function withFlip(
  container: HTMLElement | undefined,
  mutate: () => void,
  zoom = 1,
): void {
  if (!container || typeof requestAnimationFrame === 'undefined') {
    mutate()
    return
  }

  const first = new Map<string, DOMRect>()
  for (const el of container.querySelectorAll<HTMLElement>('[data-flip-id]')) {
    first.set(el.dataset.flipId!, el.getBoundingClientRect())
  }

  mutate()

  // Total (before - after) per surviving element — what its visual offset
  // would be if it were translated alone. Descendants subtract the nearest
  // FLIP'd ancestor's total to avoid double translation.
  const totals = new Map<HTMLElement, Delta>()
  const moved: HTMLElement[] = []

  // querySelectorAll returns document order: ancestors before descendants.
  for (const el of container.querySelectorAll<HTMLElement>('[data-flip-id]')) {
    const before = first.get(el.dataset.flipId!)
    if (!before) continue // entering: CSS dag-pop handles it
    const after = el.getBoundingClientRect()
    const total: Delta = {
      dx: toWorld(before.left - after.left, zoom),
      dy: toWorld(before.top - after.top, zoom),
    }
    totals.set(el, total)

    const ancestor = el.parentElement
      ? (el.parentElement.closest('[data-flip-id]') as HTMLElement | null)
      : null
    const carried = (ancestor && totals.get(ancestor)) || { dx: 0, dy: 0 }
    const dx = total.dx - carried.dx
    const dy = total.dy - carried.dy
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue

    el.style.transition = 'none'
    el.style.transform = `translate(${dx}px, ${dy}px)`
    moved.push(el)
  }
  if (moved.length === 0) return

  // Force a style flush so the inverted transforms are committed before the
  // transition starts.
  void container.offsetWidth

  requestAnimationFrame(() => {
    for (const el of moved) {
      el.style.transition = `transform ${FLIP_DURATION_MS}ms ${EASE}`
      el.style.transform = ''
    }
    setTimeout(() => {
      for (const el of moved) {
        el.style.transition = ''
        el.style.transform = ''
      }
    }, FLIP_DURATION_MS + 50)
  })
}
