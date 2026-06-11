// Unit tests for the v5 (Dossier + DAG + Inbox destinations) URL contract.
// The Dossier (TE-8) is the primary destination and the default at "/".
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
  test('bare root is the default state (the Workload dossier)', () => {
    expect(parseLocation('/', '')).toEqual(defaultUrlState())
    expect(parseLocation('', '')).toEqual(defaultUrlState())
    expect(defaultUrlState().view).toBe('dossier')
    expect(defaultUrlState().doc).toBeNull()
  })

  test('/f/<id> is a facet dossier', () => {
    const st = parseLocation(`/f/${A}`, '')
    expect(st.view).toBe('dossier')
    expect(st.doc).toBe(A)
  })

  test('/dag is the execution-DAG canvas', () => {
    expect(parseLocation('/dag', '')).toEqual({ ...defaultUrlState(), view: 'dag' })
    expect(parseLocation('/dag/', '')).toEqual({ ...defaultUrlState(), view: 'dag' })
  })

  test('sel + open + hid + arch round out the full state', () => {
    const st = parseLocation('/dag', `?sel=${A}&open=${B},${C}&hid=${A}~${B}&arch=1`)
    expect(st.sel).toBe(A)
    expect(st.open).toEqual([B, C])
    expect(st.hidden).toEqual([HID_AB])
    expect(st.showArchived).toBe(true)
  })

  test('hid dedupes, drops malformed entries, preserves order', () => {
    const st = parseLocation('/dag', `hid=${A}~${B},,${C}~${B},${A}~${B},notakey`)
    expect(st.hidden).toEqual([HID_AB, HID_CB])
  })

  test('open dedupes and drops empties, preserving order', () => {
    const st = parseLocation('/dag', `open=${B},,${C},${B}`)
    expect(st.open).toEqual([B, C])
  })

  test('unknown paths behave like / (the dossier)', () => {
    const st = parseLocation('/whatever', `sel=${A}`)
    expect(st.view).toBe('dossier')
    expect(st.sel).toBe(A)
  })

  test('/inbox is the approval-inbox destination (inbox re-add)', () => {
    expect(parseLocation('/inbox', '')).toEqual({ ...defaultUrlState(), view: 'inbox' })
    expect(parseLocation('/inbox/', '')).toEqual({ ...defaultUrlState(), view: 'inbox' })
  })

  test('the shared query params survive on every destination', () => {
    for (const path of ['/inbox', '/dag', `/f/${C}`]) {
      const st = parseLocation(path, `?sel=${A}&open=${B}&arch=1`)
      expect(st.sel).toBe(A)
      expect(st.open).toEqual([B])
      expect(st.showArchived).toBe(true)
    }
  })

  test('legacy /b/<id> maps the scope root to a canvas selection', () => {
    const st = parseLocation(`/b/${A}`, '')
    expect(st.view).toBe('dag') // the old "/" destination IS today's /dag
    expect(st.sel).toBe(A)
    expect(st.open).toEqual([])
  })

  test('legacy v1 ?focal wins over ?scope; scope falls back to its last id', () => {
    const focal = parseLocation('/', `scope=${A},${B}&view=graph&focal=${C}`)
    expect(focal.sel).toBe(C)
    expect(focal.view).toBe('dag') // v1 links deep-linked the canvas
    const scope = parseLocation('/', `scope=${A},${B}&view=graph`)
    expect(scope.sel).toBe(B)
    expect(scope.view).toBe('dag')
  })

  test('legacy v1 params never steal an explicit destination', () => {
    expect(parseLocation(`/f/${A}`, `focal=${C}`).view).toBe('dossier')
    expect(parseLocation(`/f/${A}`, `focal=${C}`).doc).toBe(A)
    expect(parseLocation('/inbox', `focal=${C}`).view).toBe('inbox')
  })

  test('canonical ?sel overrides any legacy mapping', () => {
    expect(parseLocation(`/b/${A}`, `sel=${B}`).sel).toBe(B)
  })
})

describe('serializeState', () => {
  test('defaults serialize to "/" with no params (the Workload dossier)', () => {
    expect(serializeState(defaultUrlState())).toBe('/')
  })

  test('a facet dossier serializes to /f/<id>', () => {
    expect(serializeState({ ...defaultUrlState(), doc: A })).toBe(`/f/${A}`)
  })

  test('the DAG canvas serializes to "/dag"', () => {
    expect(serializeState({ ...defaultUrlState(), view: 'dag' })).toBe('/dag')
  })

  test('the inbox destination serializes to "/inbox"', () => {
    expect(serializeState({ ...defaultUrlState(), view: 'inbox' })).toBe('/inbox')
    expect(serializeState({ ...defaultUrlState(), view: 'inbox', sel: A })).toBe(
      `/inbox?sel=${A}`,
    )
  })

  test('a non-dossier view ignores doc in the path (params still apply)', () => {
    expect(serializeState({ ...defaultUrlState(), view: 'dag', doc: A })).toBe('/dag')
  })

  test('param order is deterministic: sel, open, hid, arch', () => {
    const st: UrlState = {
      view: 'dag',
      doc: null,
      root: null,
      sel: A,
      open: [B, C],
      hidden: [HID_AB],
      showArchived: true,
      zoom: 1,
    }
    expect(serializeState(st)).toBe(`/dag?sel=${A}&open=${B},${C}&hid=${A}~${B}&arch=1`)
  })

  test('?root= (TE-11 canvas tree) serializes first and round-trips; null is omitted', () => {
    expect(serializeState({ ...defaultUrlState(), view: 'dag', root: C })).toBe(
      `/dag?root=${C}`,
    )
    expect(serializeState({ ...defaultUrlState(), view: 'dag', root: C, sel: A })).toBe(
      `/dag?root=${C}&sel=${A}`,
    )
    expect(parseLocation('/dag', `root=${C}`).root).toBe(C)
    expect(parseLocation('/dag', '').root).toBeNull()
    // Destination-independent: a dossier URL keeps the canvas tree.
    expect(parseLocation(`/f/${A}`, `root=${C}`).root).toBe(C)
  })

  test('open joins with literal commas (UUIDs are URL-safe)', () => {
    const st: UrlState = {
      view: 'dag',
      doc: null,
      root: null,
      sel: null,
      open: [B, C],
      hidden: [],
      showArchived: false,
      zoom: 1,
    }
    expect(serializeState(st)).toBe(`/dag?open=${B},${C}`)
  })

  test('hidden edges write `->` as `~` (pasteable, no percent-encoding)', () => {
    const st: UrlState = {
      view: 'dag',
      doc: null,
      root: null,
      sel: null,
      open: [],
      hidden: [HID_AB, HID_CB],
      showArchived: false,
      zoom: 1,
    }
    expect(serializeState(st)).toBe(`/dag?hid=${A}~${B},${C}~${B}`)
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

  test('round trip: parse(serialize(s)) === s (all destinations)', () => {
    const states: UrlState[] = [
      { view: 'dag', doc: null, root: null, sel: A, open: [C, B], hidden: [HID_CB, HID_AB], showArchived: true, zoom: 1 },
      { view: 'inbox', doc: null, root: null, sel: A, open: [C, B], hidden: [HID_CB, HID_AB], showArchived: true, zoom: 1 },
      { view: 'dag', doc: null, root: C, sel: A, open: [B], hidden: [], showArchived: false, zoom: 1 },
      { view: 'dossier', doc: A, root: B, sel: B, open: [C], hidden: [HID_AB], showArchived: false, zoom: 1 },
      { view: 'dossier', doc: null, root: null, sel: null, open: [], hidden: [], showArchived: false, zoom: 1 },
    ]
    for (const st of states) {
      const url = serializeState(st)
      const [path, search] = url.split('?')
      expect(parseLocation(path!, search ?? '')).toEqual(st)
    }
  })
})

describe('classifyTransition', () => {
  const base: UrlState = {
    view: 'dag',
    doc: null,
    root: null,
    sel: null,
    open: [],
    hidden: [],
    showArchived: false,
    zoom: 1,
  }

  test('identical states do not touch history', () => {
    expect(classifyTransition(base, { ...base, open: [] })).toBe('none')
  })

  test('destination switches push (back walks Dossier <-> DAG <-> Inbox)', () => {
    expect(classifyTransition(base, { ...base, view: 'inbox' })).toBe('push')
    expect(classifyTransition({ ...base, view: 'inbox' }, base)).toBe('push')
    expect(classifyTransition(base, { ...base, view: 'dossier' })).toBe('push')
    // Even when only sel changes alongside (open-in-DAG from a row).
    expect(classifyTransition({ ...base, view: 'inbox' }, { ...base, sel: A })).toBe('push')
  })

  test('dossier descent pushes (back walks the document trail)', () => {
    const doss = { ...base, view: 'dossier' as const }
    expect(classifyTransition(doss, { ...doss, doc: A })).toBe('push')
    expect(classifyTransition({ ...doss, doc: A }, { ...doss, doc: B })).toBe('push')
    expect(classifyTransition({ ...doss, doc: A }, doss)).toBe('push')
  })

  test('canvas-root switches push (TE-11: switching trees is navigation)', () => {
    expect(classifyTransition(base, { ...base, root: C })).toBe('push')
    expect(classifyTransition({ ...base, root: C }, { ...base, root: null })).toBe('push')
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
        doc: null,
        sel: A,
        open: [A],
        hidden: [HID_AB],
        showArchived: false,
        zoom: 1,
      }),
    ).toBe('push')
  })
})
