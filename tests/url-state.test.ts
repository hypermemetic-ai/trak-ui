// Unit tests for the v3 (single-view DAG) URL contract. Run with `bun test`.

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

describe('parseLocation', () => {
  test('bare root is the default state', () => {
    expect(parseLocation('/', '')).toEqual(defaultUrlState())
    expect(parseLocation('', '')).toEqual(defaultUrlState())
  })

  test('sel + open + arch round out the full state', () => {
    const st = parseLocation('/', `?sel=${A}&open=${B},${C}&arch=1`)
    expect(st.sel).toBe(A)
    expect(st.open).toEqual([B, C])
    expect(st.showArchived).toBe(true)
  })

  test('open dedupes and drops empties, preserving order', () => {
    const st = parseLocation('/', `open=${B},,${C},${B}`)
    expect(st.open).toEqual([B, C])
  })

  test('unknown paths behave like /', () => {
    expect(parseLocation('/whatever', `sel=${A}`).sel).toBe(A)
  })

  test('legacy /inbox redirects home (selection unrecoverable)', () => {
    expect(parseLocation('/inbox', '')).toEqual(defaultUrlState())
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

  test('param order is deterministic: sel, open, arch', () => {
    const st: UrlState = { sel: A, open: [B, C], showArchived: true }
    expect(serializeState(st)).toBe(`/?sel=${A}&open=${B},${C}&arch=1`)
  })

  test('open joins with literal commas (UUIDs are URL-safe)', () => {
    const st: UrlState = { sel: null, open: [B, C], showArchived: false }
    expect(serializeState(st)).toBe(`/?open=${B},${C}`)
  })

  test('round trip: parse(serialize(s)) === s', () => {
    const st: UrlState = { sel: A, open: [C, B], showArchived: true }
    const url = serializeState(st)
    const [path, search] = url.split('?')
    expect(parseLocation(path!, search ?? '')).toEqual(st)
  })
})

describe('classifyTransition', () => {
  const base: UrlState = { sel: null, open: [], showArchived: false }

  test('identical states do not touch history', () => {
    expect(classifyTransition(base, { ...base, open: [] })).toBe('none')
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

  test('selection and archived-filter changes replace', () => {
    expect(classifyTransition(base, { ...base, sel: A })).toBe('replace')
    expect(classifyTransition({ ...base, sel: A }, { ...base, sel: null })).toBe(
      'replace',
    )
    expect(classifyTransition(base, { ...base, showArchived: true })).toBe('replace')
  })

  test('open change dominates sel change', () => {
    expect(
      classifyTransition(base, { sel: A, open: [A], showArchived: false }),
    ).toBe('push')
  })
})
