// Unit tests for the v4 (DAG + Inbox destinations) URL contract.
// Run with `bun test`.

import { describe, expect, test } from 'bun:test'
import {
  parseLocation,
  serializeState,
  classifyTransition,
  defaultUrlState,
  type UrlState,
} from '../src/core/url-state'

const A = '11111111-1111-1111-1111-111111111111'
const B = '22222222-2222-2222-2222-222222222222'
const C = '33333333-3333-3333-3333-333333333333'

/** Hidden-edge keys are `up->down`; in the URL the arrow is written `~`. */
const HID_AB = `${A}->${B}`
const HID_CB = `${C}->${B}`

describe('parseLocation', () => {
  test('bare root is the default state', () => {
    expect(parseLocation('/', '')).toEqual(defaultUrlState())
    expect(parseLocation('', '')).toEqual(defaultUrlState())
  })

  test('sel + open + hid + arch round out the full state', () => {
    const st = parseLocation('/', `?sel=${A}&open=${B},${C}&hid=${A}~${B}&arch=1`)
    expect(st.sel).toBe(A)
    expect(st.open).toEqual([B, C])
    expect(st.hidden).toEqual([HID_AB])
    expect(st.showArchived).toBe(true)
  })

  test('hid dedupes, drops malformed entries, preserves order', () => {
    const st = parseLocation('/', `hid=${A}~${B},,${C}~${B},${A}~${B},notakey`)
    expect(st.hidden).toEqual([HID_AB, HID_CB])
  })

  test('open dedupes and drops empties, preserving order', () => {
    const st = parseLocation('/', `open=${B},,${C},${B}`)
    expect(st.open).toEqual([B, C])
  })

  test('unknown paths behave like /', () => {
    expect(parseLocation('/whatever', `sel=${A}`).sel).toBe(A)
  })

  test('/inbox is the approval-inbox destination (inbox re-add)', () => {
    expect(parseLocation('/inbox', '')).toEqual({ ...defaultUrlState(), view: 'inbox' })
    expect(parseLocation('/inbox/', '')).toEqual({ ...defaultUrlState(), view: 'inbox' })
  })

  test('/inbox keeps the shared query params (the DAG working set survives)', () => {
    const st = parseLocation('/inbox', `?sel=${A}&open=${B}&arch=1`)
    expect(st.view).toBe('inbox')
    expect(st.sel).toBe(A)
    expect(st.open).toEqual([B])
    expect(st.showArchived).toBe(true)
  })

  test('legacy /b/<id> maps the scope root to sel', () => {
    const st = parseLocation(`/b/${A}`, '')
    expect(st.sel).toBe(A)
    expect(st.open).toEqual([])
  })

  test('legacy v1 ?focal wins over ?scope; scope falls back to its last id', () => {
    expect(parseLocation('/', `scope=${A},${B}&view=graph&focal=${C}`).sel).toBe(C)
    expect(parseLocation('/', `scope=${A},${B}&view=graph`).sel).toBe(B)
  })

  test('canonical ?sel overrides any legacy mapping', () => {
    expect(parseLocation(`/b/${A}`, `sel=${B}`).sel).toBe(B)
  })
})

describe('serializeState', () => {
  test('defaults serialize to "/" with no params', () => {
    expect(serializeState(defaultUrlState())).toBe('/')
  })

  test('the inbox destination serializes to "/inbox"', () => {
    expect(serializeState({ ...defaultUrlState(), view: 'inbox' })).toBe('/inbox')
    expect(serializeState({ ...defaultUrlState(), view: 'inbox', sel: A })).toBe(
      `/inbox?sel=${A}`,
    )
  })

  test('param order is deterministic: sel, open, hid, arch', () => {
    const st: UrlState = { view: 'dag', sel: A, open: [B, C], hidden: [HID_AB], showArchived: true, zoom: 1 }
    expect(serializeState(st)).toBe(`/?sel=${A}&open=${B},${C}&hid=${A}~${B}&arch=1`)
  })

  test('open joins with literal commas (UUIDs are URL-safe)', () => {
    const st: UrlState = { view: 'dag', sel: null, open: [B, C], hidden: [], showArchived: false, zoom: 1 }
    expect(serializeState(st)).toBe(`/?open=${B},${C}`)
  })

  test('hidden edges write `->` as `~` (pasteable, no percent-encoding)', () => {
    const st: UrlState = { view: 'dag', sel: null, open: [], hidden: [HID_AB, HID_CB], showArchived: false, zoom: 1 }
    expect(serializeState(st)).toBe(`/?hid=${A}~${B},${C}~${B}`)
  })

  test('?z= zoom round-trips; default (1) is never serialized', () => {
    // Parse: clamped to [0.2, 2]; invalid values fall back to 1.
    expect(parseLocation('/', 'z=0.5').zoom).toBe(0.5)
    expect(parseLocation('/', 'z=0.05').zoom).toBe(0.2)
    expect(parseLocation('/', 'z=9').zoom).toBe(2)
    expect(parseLocation('/', 'z=1').zoom).toBe(1)
    expect(parseLocation('/', 'z=banana').zoom).toBe(1)
    expect(parseLocation('/', 'z=-1').zoom).toBe(1)
    // Serialize: canonical 2-decimal form, last in param order, omitted at 1.
    expect(serializeState({ ...defaultUrlState(), zoom: 0.5 })).toBe('/?z=0.5')
    expect(serializeState({ ...defaultUrlState(), zoom: 1 })).toBe('/')
    expect(serializeState({ ...defaultUrlState(), zoom: 0.666666 })).toBe('/?z=0.67')
    expect(
      serializeState({ ...defaultUrlState(), sel: A, showArchived: true, zoom: 1.25 }),
    ).toBe(`/?sel=${A}&arch=1&z=1.25`)
    // Round trip at a canonical value.
    const st = { ...defaultUrlState(), zoom: 0.75 }
    const [path, search] = serializeState(st).split('?')
    expect(parseLocation(path!, search ?? '')).toEqual(st)
  })

  test('round trip: parse(serialize(s)) === s (both destinations)', () => {
    for (const view of ['dag', 'inbox'] as const) {
      const st: UrlState = { view, sel: A, open: [C, B], hidden: [HID_CB, HID_AB], showArchived: true, zoom: 1 }
      const url = serializeState(st)
      const [path, search] = url.split('?')
      expect(parseLocation(path!, search ?? '')).toEqual(st)
    }
  })
})

describe('classifyTransition', () => {
  const base: UrlState = { view: 'dag', sel: null, open: [], hidden: [], showArchived: false, zoom: 1 }

  test('identical states do not touch history', () => {
    expect(classifyTransition(base, { ...base, open: [] })).toBe('none')
  })

  test('destination switches push (back walks DAG <-> Inbox)', () => {
    expect(classifyTransition(base, { ...base, view: 'inbox' })).toBe('push')
    expect(classifyTransition({ ...base, view: 'inbox' }, base)).toBe('push')
    // Even when only sel changes alongside (open-in-DAG from a row).
    expect(classifyTransition({ ...base, view: 'inbox' }, { ...base, sel: A })).toBe('push')
  })

  test('expansion changes push (back button walks the working set)', () => {
    expect(classifyTransition(base, { ...base, open: [A] })).toBe('push')
    expect(classifyTransition({ ...base, open: [A, B] }, { ...base, open: [A] })).toBe(
      'push',
    )
    // Same length, different order/content is still a push.
    expect(
      classifyTransition({ ...base, open: [A, B] }, { ...base, open: [B, A] }),
    ).toBe('push')
  })

  test('selection, hidden-edge, and archived-filter changes replace', () => {
    expect(classifyTransition(base, { ...base, sel: A })).toBe('replace')
    expect(classifyTransition({ ...base, sel: A }, { ...base, sel: null })).toBe(
      'replace',
    )
    expect(classifyTransition(base, { ...base, hidden: [HID_AB] })).toBe('replace')
    expect(
      classifyTransition({ ...base, hidden: [HID_AB] }, { ...base, hidden: [] }),
    ).toBe('replace')
    expect(classifyTransition(base, { ...base, showArchived: true, zoom: 1 })).toBe('replace')
  })

  test('zoom changes replace (a viewing preference, not navigation)', () => {
    expect(classifyTransition(base, { ...base, zoom: 0.5 })).toBe('replace')
    expect(classifyTransition({ ...base, zoom: 0.5 }, base)).toBe('replace')
    // …but an open change alongside still pushes.
    expect(classifyTransition(base, { ...base, zoom: 0.5, open: [A] })).toBe('push')
  })

  test('open change dominates sel/hid changes', () => {
    expect(
      classifyTransition(base, {
        view: 'dag',
        sel: A,
        open: [A],
        hidden: [HID_AB],
        showArchived: false, zoom: 1,
      }),
    ).toBe('push')
  })
})
