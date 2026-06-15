// TE-24: unit tests for the raw-lens formatter (core/raw-facet.ts) — the
// meta-flatten + pretty-print + copy-payload logic the side drawer renders.

import { describe, expect, test } from 'bun:test'
import { prettyJson, rawMetaEntries, rawCopyPayload } from '../src/core/raw-facet'
import type { DagNode } from '../src/core/dag'

const facet = (over: Partial<DagNode> = {}): DagNode => ({
  id: '08a17a63-a83d-4fe4-8b27-3eafcf717cc0',
  title: 'TE-24 · raw facet view',
  status: 'active',
  parentId: '516a41ba-6beb-499b-a479-01081cf527cb',
  body: '## Problem\nThe rendered view can hide content.\n',
  meta: {
    tags: ['build', 'trak-ui', 'ui'],
    tenant: 'hypermemetic',
    conversation: 'f4bd4902-fae2-44e3-bf8b-5b0bc07d8446',
  },
  owner: 'ben',
  createdAt: '2026-06-15T02:42:32.385787Z',
  updatedAt: '2026-06-15T02:42:32.385787Z',
  ...over,
})

describe('prettyJson', () => {
  test('passes scalars through, skips empties', () => {
    expect(prettyJson('hi')).toBe('hi')
    expect(prettyJson(42)).toBe('42')
    expect(prettyJson(true)).toBe('true')
    expect(prettyJson('  ')).toBeNull()
    expect(prettyJson(null)).toBeNull()
    expect(prettyJson(undefined)).toBeNull()
    expect(prettyJson([])).toBeNull()
    expect(prettyJson({})).toBeNull()
  })

  test('indents arrays and objects', () => {
    expect(prettyJson(['a', 'b'])).toBe('[\n  "a",\n  "b"\n]')
    expect(prettyJson({ b: 1, a: 2 })).toBe('{\n  "a": 2,\n  "b": 1\n}')
  })

  test('sorts object keys at every depth, deterministically', () => {
    const v = { z: { y: 1, x: 2 }, a: 3 }
    expect(prettyJson(v)).toBe('{\n  "a": 3,\n  "z": {\n    "x": 2,\n    "y": 1\n  }\n}')
  })
})

describe('rawMetaEntries', () => {
  test('emits top-level fields then sorted meta bag', () => {
    const entries = rawMetaEntries(facet())
    const keys = entries.map((e) => e.key)
    expect(keys.slice(0, 6)).toEqual([
      'id',
      'status',
      'parent_id',
      'owner',
      'created_at',
      'updated_at',
    ])
    // meta bag follows in sorted order
    expect(keys.slice(6)).toEqual(['conversation', 'tags', 'tenant'])
  })

  test('tags/array values are marked pretty (rendered as <pre>)', () => {
    const tags = rawMetaEntries(facet()).find((e) => e.key === 'tags')!
    expect(tags.pretty).toBe(true)
    expect(tags.value).toContain('"build"')
    const status = rawMetaEntries(facet()).find((e) => e.key === 'status')!
    expect(status.pretty).toBe(false)
    expect(status.value).toBe('active')
  })

  test('drops null parent and empty meta values', () => {
    const entries = rawMetaEntries(
      facet({ parentId: null, meta: { tenant: 'hypermemetic', empty: '', nada: null } }),
    )
    const keys = entries.map((e) => e.key)
    expect(keys).not.toContain('parent_id')
    expect(keys).not.toContain('empty')
    expect(keys).not.toContain('nada')
    expect(keys).toContain('tenant')
  })
})

describe('rawCopyPayload', () => {
  test('includes the verbatim body and pretty meta JSON', () => {
    const text = rawCopyPayload(facet())
    expect(text).toContain('## body')
    expect(text).toContain('The rendered view can hide content.')
    expect(text).toContain('## meta')
    expect(text).toContain('"status": "active"')
    expect(text).toContain('"tenant": "hypermemetic"')
  })

  test('handles a null body without throwing', () => {
    const text = rawCopyPayload(facet({ body: null }))
    expect(text).toContain('## body')
    expect(text).toContain('## meta')
  })
})
