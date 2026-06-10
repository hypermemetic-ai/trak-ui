// Unit tests for the pure zoom math (core/zoom.ts). Run with `bun test`.

import { describe, expect, test } from 'bun:test'
import {
  clampZoom,
  wheelZoom,
  toWorld,
  zoomAtPoint,
  fitZoom,
  formatZoom,
  parseZoom,
  ZOOM_MIN,
  ZOOM_MAX,
} from '../src/core/zoom'

describe('clampZoom', () => {
  test('passes values inside the range through', () => {
    expect(clampZoom(1)).toBe(1)
    expect(clampZoom(0.5)).toBe(0.5)
    expect(clampZoom(2)).toBe(2)
  })

  test('clamps to [0.2, 2]', () => {
    expect(clampZoom(0.01)).toBe(ZOOM_MIN)
    expect(clampZoom(50)).toBe(ZOOM_MAX)
  })

  test('garbage falls back to 1', () => {
    expect(clampZoom(NaN)).toBe(1)
    expect(clampZoom(-3)).toBe(1)
    expect(clampZoom(0)).toBe(1)
    expect(clampZoom(Infinity)).toBe(ZOOM_MAX)
  })
})

describe('wheelZoom', () => {
  test('scroll up (negative deltaY) zooms in, down zooms out', () => {
    expect(wheelZoom(1, -100)).toBeGreaterThan(1)
    expect(wheelZoom(1, 100)).toBeLessThan(1)
  })

  test('is multiplicative and symmetric (in then out lands home)', () => {
    const z = wheelZoom(wheelZoom(0.8, -120), 120)
    expect(z).toBeCloseTo(0.8, 10)
  })

  test('saturates at the range bounds', () => {
    expect(wheelZoom(ZOOM_MAX, -500)).toBe(ZOOM_MAX)
    expect(wheelZoom(ZOOM_MIN, 500)).toBe(ZOOM_MIN)
  })
})

describe('toWorld (gBCR normalization for FLIP)', () => {
  test('identity at zoom 1', () => {
    expect(toWorld(42, 1)).toBe(42)
  })

  test('visual deltas divide by the zoom factor', () => {
    expect(toWorld(50, 0.5)).toBe(100) // 50 visual px = 100 world px at 0.5×
    expect(toWorld(50, 2)).toBe(25)
    expect(toWorld(-30, 0.5)).toBe(-60)
  })
})

describe('zoomAtPoint (cursor anchoring)', () => {
  const PAD = 24

  /** The invariant: the world point under the pointer must not move. */
  const worldUnderPointer = (
    scroll: { left: number; top: number },
    point: { x: number; y: number },
    zoom: number,
  ) => ({
    x: (scroll.left + point.x - PAD) / zoom,
    y: (scroll.top + point.y - PAD) / zoom,
  })

  test('keeps the world point under the cursor fixed across the change', () => {
    const point = { x: 413, y: 287 }
    const scroll = { left: 900, top: 350 }
    const zoom = 1
    const nextZoom = 0.5
    const before = worldUnderPointer(scroll, point, zoom)
    const next = zoomAtPoint({ zoom, nextZoom, point, scroll, pad: PAD })
    const after = worldUnderPointer(next, point, nextZoom)
    expect(after.x).toBeCloseTo(before.x, 6)
    expect(after.y).toBeCloseTo(before.y, 6)
  })

  test('round trip returns to the original scroll position', () => {
    const point = { x: 200, y: 150 }
    const start = { left: 480, top: 320 }
    const mid = zoomAtPoint({ zoom: 1, nextZoom: 1.6, point, scroll: start, pad: PAD })
    const back = zoomAtPoint({ zoom: 1.6, nextZoom: 1, point, scroll: mid, pad: PAD })
    expect(back.left).toBeCloseTo(start.left, 6)
    expect(back.top).toBeCloseTo(start.top, 6)
  })

  test('never returns negative scroll offsets', () => {
    const s = zoomAtPoint({
      zoom: 1,
      nextZoom: 0.2,
      point: { x: 700, y: 500 },
      scroll: { left: 0, top: 0 },
      pad: PAD,
    })
    expect(s.left).toBeGreaterThanOrEqual(0)
    expect(s.top).toBeGreaterThanOrEqual(0)
  })
})

describe('fitZoom', () => {
  test('frames wide content by the binding axis', () => {
    // The known pain case: a ~2300px-wide merged-component graph in a
    // ~1150px viewport budget -> 0.5×.
    expect(fitZoom({ w: 2300, h: 600 }, { w: 1150, h: 900 })).toBeCloseTo(0.5, 6)
    // Tall content binds on height.
    expect(fitZoom({ w: 400, h: 2000 }, { w: 1200, h: 1000 })).toBeCloseTo(0.5, 6)
  })

  test('never zooms past 100% (small graphs stay natural size)', () => {
    expect(fitZoom({ w: 300, h: 200 }, { w: 1200, h: 900 })).toBe(1)
  })

  test('clamps at the floor for huge graphs', () => {
    expect(fitZoom({ w: 50000, h: 400 }, { w: 1000, h: 900 })).toBe(ZOOM_MIN)
  })

  test('degenerate content fits at 100%', () => {
    expect(fitZoom({ w: 0, h: 0 }, { w: 1000, h: 900 })).toBe(1)
  })
})

describe('formatZoom / parseZoom', () => {
  test('canonical 2-decimal form without trailing zeros', () => {
    expect(formatZoom(0.5)).toBe('0.5')
    expect(formatZoom(1.25)).toBe('1.25')
    expect(formatZoom(0.666666)).toBe('0.67')
    expect(formatZoom(1)).toBe('1')
  })

  test('parse rejects junk and the default, clamps the rest', () => {
    expect(parseZoom(null)).toBeNull()
    expect(parseZoom('')).toBeNull()
    expect(parseZoom('1')).toBeNull() // default never round-trips
    expect(parseZoom('x')).toBeNull()
    expect(parseZoom('-2')).toBeNull()
    expect(parseZoom('0.5')).toBe(0.5)
    expect(parseZoom('0.01')).toBe(ZOOM_MIN)
    expect(parseZoom('99')).toBe(ZOOM_MAX)
  })

  test('format(parse(v)) is stable', () => {
    for (const v of ['0.2', '0.5', '0.75', '1.25', '2']) {
      expect(formatZoom(parseZoom(v)!)).toBe(v)
    }
  })
})
