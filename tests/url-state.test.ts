// Unit tests for src/core/url-state.ts (nav-consolidation v2).
//
// Covers pathname routing (/inbox, /b, /b/:id), param parsing, deterministic
// serialization, round-trips, the push/replace transition contract, the
// drill-from-search rule, and the legacy v1 redirect shim.

import { describe, expect, test } from 'bun:test'
import {
  parseLocation,
  serializeState,
  classifyTransition,
  applyDrillFromSearch,
  defaultUrlState,
  type UrlState,
} from '../src/core/url-state'

describe('parseLocation — destinations', () => {
  test('"/" with no params yields the default landing (/inbox)', () => {
    expect(parseLocation('/', '')).toEqual({
      dest: 'inbox',
      facetId: null,
      lens: 'outline',
      sel: null,
      tab: 'body',
      q: '',
      layout: 'radial',
    })
  })

  test('"/inbox" parses as inbox', () => {
    const s = parseLocation('/inbox', '')
    expect(s.dest).toBe('inbox')
    expect(s.facetId).toBeNull()
  })

  test('"/b" parses as browse at the workspace root', () => {
    const s = parseLocation('/b', '')
    expect(s.dest).toBe('browse')
    expect(s.facetId).toBeNull()
    expect(s.lens).toBe('outline')
  })

  test('"/b/<id>" parses the scope facet id', () => {
    const s = parseLocation('/b/abc-123', '')
    expect(s.dest).toBe('browse')
    expect(s.facetId).toBe('abc-123')
  })

  test('trailing slashes are tolerated', () => {
    expect(parseLocation('/inbox/', '').dest).toBe('inbox')
    expect(parseLocation('/b/abc/', '').facetId).toBe('abc')
  })

  test('unknown pathname falls back to default landing', () => {
    const s = parseLocation('/nonsense', '')
    expect(s).toEqual(defaultUrlState())
  })
})

describe('parseLocation — params', () => {
  test('?lens=graph parses lens, rest defaults', () => {
    const s = parseLocation('/b', '?lens=graph')
    expect(s.lens).toBe('graph')
    expect(s.sel).toBeNull()
  })

  test('every lens kind parses', () => {
    for (const lens of ['outline', 'graph', 'board', 'map'] as const) {
      expect(parseLocation('/b', `?lens=${lens}`).lens).toBe(lens)
    }
  })

  test('?lens=invalid falls back to outline', () => {
    expect(parseLocation('/b', '?lens=invalid').lens).toBe('outline')
  })

  test('?sel=<id> parses selection on browse', () => {
    expect(parseLocation('/b', '?sel=x').sel).toBe('x')
  })

  test('?sel=<id> parses selection on inbox too', () => {
    expect(parseLocation('/inbox', '?sel=x').sel).toBe('x')
  })

  test('?q=auth parses q on browse', () => {
    expect(parseLocation('/b', '?q=auth').q).toBe('auth')
  })

  test('q is ignored on inbox (inbox has its own filter)', () => {
    expect(parseLocation('/inbox', '?q=auth').q).toBe('')
  })

  test('decodes percent-encoded q value', () => {
    expect(parseLocation('/b', '?q=hello%20world').q).toBe('hello world')
  })

  test('?layout=tree parses layout', () => {
    expect(parseLocation('/b', '?layout=tree').layout).toBe('tree')
  })

  test('?layout=invalid falls back to radial', () => {
    expect(parseLocation('/b', '?layout=invalid').layout).toBe('radial')
  })

  test('?tab=children and ?tab=deps parse on browse', () => {
    expect(parseLocation('/b', '?tab=children').tab).toBe('children')
    expect(parseLocation('/b', '?tab=deps').tab).toBe('deps')
  })

  test('?tab=deps parses on inbox too (shared detail panel)', () => {
    expect(parseLocation('/inbox', '?tab=deps').tab).toBe('deps')
  })

  test('absent ?tab= means the body tab', () => {
    expect(parseLocation('/b', '?sel=x').tab).toBe('body')
  })

  test('?tab=invalid falls back to body', () => {
    expect(parseLocation('/b', '?tab=nonsense').tab).toBe('body')
  })

  test('combined params parse together', () => {
    const s = parseLocation('/b/abc', 'layout=force&q=auth&sel=x&lens=graph&tab=deps')
    expect(s).toEqual({
      dest: 'browse',
      facetId: 'abc',
      lens: 'graph',
      sel: 'x',
      tab: 'deps',
      q: 'auth',
      layout: 'force',
    })
  })
})

describe('parseLocation — legacy v1 shim', () => {
  test('?view=inbox redirects to /inbox', () => {
    const s = parseLocation('/', '?view=inbox')
    expect(s.dest).toBe('inbox')
  })

  test('?scope=a,b&view=flow maps to browse at deepest scope', () => {
    const s = parseLocation('/', '?scope=a,b&view=flow')
    expect(s.dest).toBe('browse')
    expect(s.facetId).toBe('b')
    expect(s.lens).toBe('outline') // flow lives in the detail panel now
  })

  test('?view=treemap maps to the map lens', () => {
    expect(parseLocation('/', '?view=treemap').lens).toBe('map')
  })

  test('?view=list and ?view=tree map to outline', () => {
    expect(parseLocation('/', '?view=list').lens).toBe('outline')
    expect(parseLocation('/', '?view=tree').lens).toBe('outline')
  })

  test('?view=graph and ?view=board map 1:1', () => {
    expect(parseLocation('/', '?view=graph').lens).toBe('graph')
    expect(parseLocation('/', '?view=board').lens).toBe('board')
  })

  test('legacy focal becomes sel', () => {
    const s = parseLocation('/', '?focal=x&view=flow')
    expect(s.sel).toBe('x')
    expect(s.dest).toBe('browse')
  })

  test('legacy q and layout are preserved', () => {
    const s = parseLocation('/', '?scope=a&view=graph&q=auth&layout=force')
    expect(s.q).toBe('auth')
    expect(s.layout).toBe('force')
  })

  test('bare ?scope=a (no view) lands on browse at a', () => {
    const s = parseLocation('/', '?scope=a')
    expect(s.dest).toBe('browse')
    expect(s.facetId).toBe('a')
    expect(s.lens).toBe('graph') // legacy default view was graph
  })
})

describe('serializeState', () => {
  test('default state serializes to /inbox', () => {
    expect(serializeState(defaultUrlState())).toBe('/inbox')
  })

  test('browse at workspace serializes to /b', () => {
    const s: UrlState = { ...defaultUrlState(), dest: 'browse' }
    expect(serializeState(s)).toBe('/b')
  })

  test('browse scope id goes in the path', () => {
    const s: UrlState = { ...defaultUrlState(), dest: 'browse', facetId: 'abc' }
    expect(serializeState(s)).toBe('/b/abc')
  })

  test('non-default lens serializes', () => {
    const s: UrlState = { ...defaultUrlState(), dest: 'browse', lens: 'graph' }
    expect(serializeState(s)).toBe('/b?lens=graph')
  })

  test('sel serializes on both destinations', () => {
    expect(serializeState({ ...defaultUrlState(), sel: 'x' })).toBe('/inbox?sel=x')
    expect(
      serializeState({ ...defaultUrlState(), dest: 'browse', sel: 'x' }),
    ).toBe('/b?sel=x')
  })

  test('q with space gets URL-encoded as %20', () => {
    const s: UrlState = { ...defaultUrlState(), dest: 'browse', q: 'hello world' }
    expect(serializeState(s)).toBe('/b?q=hello%20world')
  })

  test('q is not serialized on inbox', () => {
    const s: UrlState = { ...defaultUrlState(), q: 'hello' }
    expect(serializeState(s)).toBe('/inbox')
  })

  test('non-default tab serializes on both destinations', () => {
    expect(serializeState({ ...defaultUrlState(), tab: 'deps' })).toBe(
      '/inbox?tab=deps',
    )
    expect(
      serializeState({ ...defaultUrlState(), dest: 'browse', tab: 'children' }),
    ).toBe('/b?tab=children')
  })

  test('default tab (body) is never serialized', () => {
    expect(serializeState({ ...defaultUrlState(), dest: 'browse', sel: 'x' })).toBe(
      '/b?sel=x',
    )
  })

  test('param order is deterministic: lens, sel, tab, q, layout', () => {
    const s: UrlState = {
      dest: 'browse',
      facetId: 'a',
      lens: 'graph',
      sel: 'f',
      tab: 'deps',
      q: 'auth',
      layout: 'tree',
    }
    expect(serializeState(s)).toBe('/b/a?lens=graph&sel=f&tab=deps&q=auth&layout=tree')
  })
})

describe('round-trip', () => {
  function roundTrip(s: UrlState): UrlState {
    const url = serializeState(s)
    const qIdx = url.indexOf('?')
    const path = qIdx === -1 ? url : url.slice(0, qIdx)
    const search = qIdx === -1 ? '' : url.slice(qIdx)
    return parseLocation(path, search)
  }

  test('round-trips the default state', () => {
    expect(roundTrip(defaultUrlState())).toEqual(defaultUrlState())
  })

  test('round-trips a populated browse state', () => {
    const s: UrlState = {
      dest: 'browse',
      facetId: 'abc-123',
      lens: 'graph',
      sel: 'x',
      tab: 'deps',
      q: 'auth',
      layout: 'force',
    }
    expect(roundTrip(s)).toEqual(s)
  })

  test('round-trips q with spaces and special chars', () => {
    const s: UrlState = {
      ...defaultUrlState(),
      dest: 'browse',
      q: 'foo bar & baz=1',
    }
    expect(roundTrip(s)).toEqual(s)
  })

  test('round-trips through every lens kind', () => {
    for (const lens of ['outline', 'graph', 'board', 'map'] as const) {
      const s: UrlState = { ...defaultUrlState(), dest: 'browse', facetId: 'a', lens }
      expect(roundTrip(s)).toEqual(s)
    }
  })

  test('round-trips through every layout kind', () => {
    for (const layout of ['tree', 'radial', 'force'] as const) {
      const s: UrlState = { ...defaultUrlState(), dest: 'browse', layout }
      expect(roundTrip(s)).toEqual(s)
    }
  })

  test('round-trips an inbox selection', () => {
    const s: UrlState = { ...defaultUrlState(), sel: 'facet-1' }
    expect(roundTrip(s)).toEqual(s)
  })

  test('round-trips through every detail tab', () => {
    for (const tab of ['body', 'children', 'deps'] as const) {
      const s: UrlState = { ...defaultUrlState(), sel: 'facet-1', tab }
      expect(roundTrip(s)).toEqual(s)
    }
  })
})

describe('classifyTransition', () => {
  test('identical returns none', () => {
    expect(classifyTransition(defaultUrlState(), defaultUrlState())).toBe('none')
  })

  test('field-equal but referentially different returns none', () => {
    const a: UrlState = {
      dest: 'browse',
      facetId: 'x',
      lens: 'graph',
      sel: 'f',
      tab: 'deps',
      q: 'auth',
      layout: 'tree',
    }
    const b: UrlState = { ...a }
    expect(a).not.toBe(b)
    expect(classifyTransition(a, b)).toBe('none')
  })

  test('dest changed returns push', () => {
    const a = defaultUrlState()
    const b: UrlState = { ...defaultUrlState(), dest: 'browse' }
    expect(classifyTransition(a, b)).toBe('push')
  })

  test('scope (facetId) changed returns push', () => {
    const a: UrlState = { ...defaultUrlState(), dest: 'browse' }
    const b: UrlState = { ...defaultUrlState(), dest: 'browse', facetId: 'a' }
    expect(classifyTransition(a, b)).toBe('push')
  })

  test('lens-only change returns replace', () => {
    const a: UrlState = { ...defaultUrlState(), dest: 'browse' }
    const b: UrlState = { ...a, lens: 'graph' }
    expect(classifyTransition(a, b)).toBe('replace')
  })

  test('sel-only change returns replace', () => {
    const a = defaultUrlState()
    const b: UrlState = { ...defaultUrlState(), sel: 'x' }
    expect(classifyTransition(a, b)).toBe('replace')
  })

  test('q-only change returns replace', () => {
    const a: UrlState = { ...defaultUrlState(), dest: 'browse' }
    const b: UrlState = { ...a, q: 'auth' }
    expect(classifyTransition(a, b)).toBe('replace')
  })

  test('layout-only change returns replace', () => {
    const a: UrlState = { ...defaultUrlState(), dest: 'browse' }
    const b: UrlState = { ...a, layout: 'tree' }
    expect(classifyTransition(a, b)).toBe('replace')
  })

  test('tab-only change returns replace', () => {
    const a: UrlState = { ...defaultUrlState(), sel: 'x' }
    const b: UrlState = { ...a, tab: 'deps' }
    expect(classifyTransition(a, b)).toBe('replace')
  })

  test('multiple categories including scope returns push', () => {
    const a: UrlState = { ...defaultUrlState(), dest: 'browse' }
    const b: UrlState = {
      dest: 'browse',
      facetId: 'a',
      lens: 'graph',
      sel: 'x',
      tab: 'deps',
      q: 'auth',
      layout: 'tree',
    }
    expect(classifyTransition(a, b)).toBe('push')
  })

  test('sel + q together (no dest/scope) returns replace', () => {
    const a: UrlState = { ...defaultUrlState(), dest: 'browse' }
    const b: UrlState = { ...a, sel: 'x', q: 'auth' }
    expect(classifyTransition(a, b)).toBe('replace')
  })
})

describe('applyDrillFromSearch', () => {
  test('replaces scope, clears q and sel, preserves lens, tab, and layout', () => {
    const prev: UrlState = {
      dest: 'browse',
      facetId: 'a',
      lens: 'graph',
      sel: 'x',
      tab: 'deps',
      q: 'auth',
      layout: 'tree',
    }
    expect(applyDrillFromSearch(prev, 'b')).toEqual({
      dest: 'browse',
      facetId: 'b',
      lens: 'graph',
      sel: null,
      tab: 'deps',
      q: '',
      layout: 'tree',
    })
  })

  test('forces dest to browse', () => {
    const next = applyDrillFromSearch(defaultUrlState(), 'a')
    expect(next.dest).toBe('browse')
    expect(next.facetId).toBe('a')
  })

  test('drilling to workspace (null) works', () => {
    const prev: UrlState = { ...defaultUrlState(), dest: 'browse', facetId: 'a' }
    expect(applyDrillFromSearch(prev, null).facetId).toBeNull()
  })
})
