// Unit tests for src/core/url-state.ts (URL-2).
//
// Every row in the URL-2 ticket's input/output tables is asserted here, plus
// a round-trip property and the classifyTransition equality contract.

import { describe, expect, test } from 'bun:test'
import {
  parseUrl,
  serializeState,
  classifyTransition,
  applyDrillFromSearch,
  defaultUrlState,
  type UrlState,
} from '../src/core/url-state'

describe('parseUrl', () => {
  test('empty string yields defaults', () => {
    expect(parseUrl('')).toEqual({
      scope: [],
      view: 'graph',
      focal: null,
      q: '',
      layout: 'radial',
    })
  })

  test('bare ? yields defaults', () => {
    expect(parseUrl('?')).toEqual(defaultUrlState())
  })

  test('?scope=a,b,c parses scope, rest defaults', () => {
    const s = parseUrl('?scope=a,b,c')
    expect(s.scope).toEqual(['a', 'b', 'c'])
    expect(s.view).toBe('graph')
    expect(s.focal).toBeNull()
    expect(s.q).toBe('')
    expect(s.layout).toBe('radial')
  })

  test('?view=flow parses view, rest defaults', () => {
    const s = parseUrl('?view=flow')
    expect(s.view).toBe('flow')
    expect(s.scope).toEqual([])
    expect(s.focal).toBeNull()
  })

  test('?focal=x parses focal, rest defaults', () => {
    const s = parseUrl('?focal=x')
    expect(s.focal).toBe('x')
    expect(s.view).toBe('graph')
  })

  test('?q=auth parses q, rest defaults', () => {
    const s = parseUrl('?q=auth')
    expect(s.q).toBe('auth')
  })

  test('?layout=tree parses layout, rest defaults', () => {
    const s = parseUrl('?layout=tree')
    expect(s.layout).toBe('tree')
  })

  test('?view=invalid falls back to default graph', () => {
    const s = parseUrl('?view=invalid')
    expect(s.view).toBe('graph')
  })

  test('?layout=invalid falls back to default radial', () => {
    const s = parseUrl('?layout=invalid')
    expect(s.layout).toBe('radial')
  })

  test('?scope= (empty value) parses as []', () => {
    const s = parseUrl('?scope=')
    expect(s.scope).toEqual([])
  })

  test('?scope=a,,b drops empty entries', () => {
    const s = parseUrl('?scope=a,,b')
    expect(s.scope).toEqual(['a', 'b'])
  })

  test('accepts query string without leading ?', () => {
    const s = parseUrl('scope=a,b&view=flow')
    expect(s.scope).toEqual(['a', 'b'])
    expect(s.view).toBe('flow')
  })

  test('decodes percent-encoded q value', () => {
    const s = parseUrl('?q=hello%20world')
    expect(s.q).toBe('hello world')
  })

  test('combined params parse together in any order', () => {
    const s = parseUrl('?layout=force&q=auth&focal=x&view=flow&scope=a,b')
    expect(s).toEqual({
      scope: ['a', 'b'],
      view: 'flow',
      focal: 'x',
      q: 'auth',
      layout: 'force',
    })
  })
})

describe('serializeState', () => {
  test('all defaults yields empty string', () => {
    expect(serializeState(defaultUrlState())).toBe('')
  })

  test('scope=[a,b] only', () => {
    const s: UrlState = { ...defaultUrlState(), scope: ['a', 'b'] }
    expect(serializeState(s)).toBe('?scope=a,b')
  })

  test('scope=[a], view=flow', () => {
    const s: UrlState = { ...defaultUrlState(), scope: ['a'], view: 'flow' }
    expect(serializeState(s)).toBe('?scope=a&view=flow')
  })

  test('q with space gets URL-encoded as %20', () => {
    const s: UrlState = { ...defaultUrlState(), q: 'hello world' }
    expect(serializeState(s)).toBe('?q=hello%20world')
  })

  test('explicit defaults are omitted', () => {
    // focal=null, view=graph, layout=radial, q="", scope=[] are all defaults.
    const s: UrlState = {
      scope: [],
      view: 'graph',
      focal: null,
      q: '',
      layout: 'radial',
    }
    expect(serializeState(s)).toBe('')
  })

  test('param order is deterministic: scope, view, focal, q, layout', () => {
    const s: UrlState = {
      scope: ['a'],
      view: 'flow',
      focal: 'f',
      q: 'auth',
      layout: 'tree',
    }
    expect(serializeState(s)).toBe('?scope=a&view=flow&focal=f&q=auth&layout=tree')
  })
})

describe('round-trip', () => {
  test('parseUrl(serializeState(s)) === s for default', () => {
    const s = defaultUrlState()
    expect(parseUrl(serializeState(s))).toEqual(s)
  })

  test('round-trips a populated state', () => {
    const s: UrlState = {
      scope: ['a', 'b', 'c'],
      view: 'flow',
      focal: 'x',
      q: 'auth',
      layout: 'force',
    }
    expect(parseUrl(serializeState(s))).toEqual(s)
  })

  test('round-trips a state with spaces and special chars in q', () => {
    const s: UrlState = {
      ...defaultUrlState(),
      q: 'foo bar & baz=1',
    }
    expect(parseUrl(serializeState(s))).toEqual(s)
  })

  test('round-trips through every view kind', () => {
    for (const view of ['graph', 'board', 'list', 'tree', 'treemap', 'flow', 'inbox'] as const) {
      const s: UrlState = { ...defaultUrlState(), view, scope: ['a'] }
      expect(parseUrl(serializeState(s))).toEqual(s)
    }
  })

  test('round-trips through every layout kind', () => {
    for (const layout of ['tree', 'radial', 'force'] as const) {
      const s: UrlState = { ...defaultUrlState(), layout, scope: ['a'] }
      expect(parseUrl(serializeState(s))).toEqual(s)
    }
  })
})

describe('classifyTransition', () => {
  test('identical returns none', () => {
    const a = defaultUrlState()
    const b = defaultUrlState()
    expect(classifyTransition(a, b)).toBe('none')
  })

  test('field-equal but referentially different returns none', () => {
    const a: UrlState = {
      scope: ['x', 'y'],
      view: 'flow',
      focal: 'f',
      q: 'auth',
      layout: 'tree',
    }
    const b: UrlState = {
      scope: ['x', 'y'],
      view: 'flow',
      focal: 'f',
      q: 'auth',
      layout: 'tree',
    }
    expect(a).not.toBe(b)
    expect(a.scope).not.toBe(b.scope)
    expect(classifyTransition(a, b)).toBe('none')
  })

  test('scope changed returns push', () => {
    const a = defaultUrlState()
    const b: UrlState = { ...defaultUrlState(), scope: ['a'] }
    expect(classifyTransition(a, b)).toBe('push')
  })

  test('view changed returns push', () => {
    const a = defaultUrlState()
    const b: UrlState = { ...defaultUrlState(), view: 'flow' }
    expect(classifyTransition(a, b)).toBe('push')
  })

  test('focal-only change returns replace', () => {
    const a = defaultUrlState()
    const b: UrlState = { ...defaultUrlState(), focal: 'x' }
    expect(classifyTransition(a, b)).toBe('replace')
  })

  test('q-only change returns replace', () => {
    const a = defaultUrlState()
    const b: UrlState = { ...defaultUrlState(), q: 'auth' }
    expect(classifyTransition(a, b)).toBe('replace')
  })

  test('layout-only change returns replace', () => {
    const a = defaultUrlState()
    const b: UrlState = { ...defaultUrlState(), layout: 'tree' }
    expect(classifyTransition(a, b)).toBe('replace')
  })

  test('multiple categories including scope returns push', () => {
    const a = defaultUrlState()
    const b: UrlState = {
      scope: ['a'],
      view: 'flow',
      focal: 'x',
      q: 'auth',
      layout: 'tree',
    }
    expect(classifyTransition(a, b)).toBe('push')
  })

  test('multiple categories including view returns push', () => {
    const a = defaultUrlState()
    const b: UrlState = {
      ...defaultUrlState(),
      view: 'flow',
      focal: 'x',
      q: 'auth',
    }
    expect(classifyTransition(a, b)).toBe('push')
  })

  test('focal + q together (no scope/view) returns replace', () => {
    const a = defaultUrlState()
    const b: UrlState = { ...defaultUrlState(), focal: 'x', q: 'auth' }
    expect(classifyTransition(a, b)).toBe('replace')
  })
})

describe('applyDrillFromSearch', () => {
  test('replaces scope, clears q and focal, preserves view and layout', () => {
    const prev: UrlState = {
      scope: ['a', 'b'],
      view: 'flow',
      focal: 'x',
      q: 'auth',
      layout: 'tree',
    }
    const next = applyDrillFromSearch(prev, ['a', 'b', 'c'])
    expect(next).toEqual({
      scope: ['a', 'b', 'c'],
      view: 'flow',
      focal: null,
      q: '',
      layout: 'tree',
    })
  })

  test('does not mutate the input scope array', () => {
    const prev = defaultUrlState()
    const drilled = ['a']
    const next = applyDrillFromSearch(prev, drilled)
    drilled.push('mutated')
    expect(next.scope).toEqual(['a'])
  })

  test('works from a default state', () => {
    const next = applyDrillFromSearch(defaultUrlState(), ['a'])
    expect(next).toEqual({
      scope: ['a'],
      view: 'graph',
      focal: null,
      q: '',
      layout: 'radial',
    })
  })
})
