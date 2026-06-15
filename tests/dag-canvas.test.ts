// Unit tests for the shared DAG canvas viewBox math (core/dag-canvas.ts).
// Run with `bun test`. Covers fit, client->view mapping, cursor-anchored wheel
// zoom (incl. the TE-29 higher sensitivity + clamps), center step zoom, and pan.

import { describe, expect, test } from 'bun:test'
import {
  fitView,
  scaleOf,
  clientToView,
  wheelZoomView,
  zoomView,
  panView,
  ZOOM_MIN,
  ZOOM_MAX,
  WHEEL_K,
  ZOOM_STEP,
  type ViewBox,
} from '../src/core/dag-canvas'

const NAT = { width: 800, height: 600 }
const rect = { left: 0, top: 0, width: 800, height: 600 } // 1:1 screen<->world

describe('fitView', () => {
  test('is the full natural box at the origin', () => {
    expect(fitView(NAT)).toEqual({ x: 0, y: 0, w: 800, h: 600 })
  })
})

describe('scaleOf', () => {
  test('1x at natural size, 2x when the viewBox is half-width', () => {
    expect(scaleOf({ x: 0, y: 0, w: 800, h: 600 }, 800)).toBe(1)
    expect(scaleOf({ x: 0, y: 0, w: 400, h: 300 }, 800)).toBe(2)
  })
})

describe('clientToView', () => {
  test('maps screen fractions into viewBox coordinates', () => {
    const v: ViewBox = { x: 0, y: 0, w: 800, h: 600 }
    expect(clientToView(v, rect, 0, 0)).toEqual({ x: 0, y: 0 })
    expect(clientToView(v, rect, 400, 300)).toEqual({ x: 400, y: 300 })
    expect(clientToView(v, rect, 800, 600)).toEqual({ x: 800, y: 600 })
  })
  test('honors a panned/zoomed viewBox', () => {
    const v: ViewBox = { x: 100, y: 50, w: 400, h: 300 }
    // center of the screen -> center of the (offset, half-size) viewBox
    expect(clientToView(v, rect, 400, 300)).toEqual({ x: 300, y: 200 })
  })
})

describe('wheelZoomView', () => {
  test('scroll up (deltaY<0) zooms IN — viewBox shrinks', () => {
    const v = fitView(NAT)
    const out = wheelZoomView(v, { x: 400, y: 300 }, -100, NAT.width)
    expect(out.w).toBeLessThan(v.w)
    expect(out.h).toBeLessThan(v.h)
    // exact factor: exp(deltaY*k)
    expect(out.w).toBeCloseTo(v.w * Math.exp(-100 * WHEEL_K), 6)
  })

  test('scroll down (deltaY>0) zooms OUT — viewBox grows', () => {
    const v: ViewBox = { x: 0, y: 0, w: 400, h: 300 } // already 2x in
    const out = wheelZoomView(v, { x: 200, y: 150 }, 100, NAT.width)
    expect(out.w).toBeGreaterThan(v.w)
  })

  test('keeps the focus world-point under the cursor', () => {
    const v = fitView(NAT)
    const focus = { x: 200, y: 150 }
    const out = wheelZoomView(v, focus, -120, NAT.width)
    // focus must still map to the same screen fraction it had before
    const fxBefore = (focus.x - v.x) / v.w
    const fxAfter = (focus.x - out.x) / out.w
    expect(fxAfter).toBeCloseTo(fxBefore, 6)
    const fyBefore = (focus.y - v.y) / v.h
    const fyAfter = (focus.y - out.y) / out.h
    expect(fyAfter).toBeCloseTo(fyBefore, 6)
  })

  test('higher sensitivity than the old 0.0022 curve (TE-29)', () => {
    // Same notch moves further: WHEEL_K is bumped, so |w change| is larger.
    expect(WHEEL_K).toBeGreaterThan(0.0022)
    const v = fitView(NAT)
    const out = wheelZoomView(v, { x: 400, y: 300 }, -100, NAT.width)
    const oldFactor = Math.exp(-100 * 0.0022)
    expect(out.w).toBeLessThan(v.w * oldFactor) // shrinks more = more sensitive
  })

  test('clamps zoom-in at ZOOM_MAX', () => {
    let v = fitView(NAT)
    for (let i = 0; i < 80; i++) v = wheelZoomView(v, { x: 400, y: 300 }, -100, NAT.width)
    expect(scaleOf(v, NAT.width)).toBeCloseTo(ZOOM_MAX, 6)
  })

  test('clamps zoom-out at ZOOM_MIN', () => {
    let v = fitView(NAT)
    for (let i = 0; i < 80; i++) v = wheelZoomView(v, { x: 400, y: 300 }, 100, NAT.width)
    expect(scaleOf(v, NAT.width)).toBeCloseTo(ZOOM_MIN, 6)
  })
})

describe('zoomView (button step)', () => {
  test('factor>1 zooms out about the center; <1 zooms in', () => {
    const v = fitView(NAT)
    const out = zoomView(v, ZOOM_STEP, NAT.width)
    expect(out.w).toBeCloseTo(v.w * ZOOM_STEP, 6)
    // center preserved
    expect(out.x + out.w / 2).toBeCloseTo(v.x + v.w / 2, 6)
    expect(out.y + out.h / 2).toBeCloseTo(v.y + v.h / 2, 6)

    const inn = zoomView(v, 1 / ZOOM_STEP, NAT.width)
    expect(inn.w).toBeLessThan(v.w)
  })

  test('respects the clamp bounds', () => {
    let v = fitView(NAT)
    for (let i = 0; i < 40; i++) v = zoomView(v, 1 / ZOOM_STEP, NAT.width)
    expect(scaleOf(v, NAT.width)).toBeCloseTo(ZOOM_MAX, 6)
  })
})

describe('panView', () => {
  test('dragging right/down moves the viewBox origin opposite (content follows)', () => {
    const v = fitView(NAT)
    const out = panView(v, rect, 30, 20) // dragged +30/+20 screen px (1:1)
    expect(out.x).toBe(v.x - 30)
    expect(out.y).toBe(v.y - 20)
    expect(out.w).toBe(v.w)
    expect(out.h).toBe(v.h)
  })

  test('scales the pixel delta by the zoom (zoomed-in pans slower in world units)', () => {
    const v: ViewBox = { x: 0, y: 0, w: 400, h: 300 } // 2x in; world/screen = 0.5
    const out = panView(v, rect, 40, 0)
    expect(out.x).toBe(-20) // 40px * (400/800)
  })
})
