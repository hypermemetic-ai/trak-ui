// TE-24: the "raw" facet lens — pure formatting for the side pop-out.
//
// The drawer shows a facet's body markdown SOURCE verbatim plus its meta
// "prettified": status/parent/owner/timestamps as a flat key/value table and
// the arbitrary `meta` bag (tags, conversation, data…) pretty-printed. This
// module is the DOM-free, bun-testable core: it turns a DagNode into the two
// things the drawer renders (a meta key/value list + a single copy payload)
// and nothing here touches SolidJS or the DOM.

import type { DagNode } from './dag'

/** One displayable meta fact. `pretty` is true for multi-line / JSON values
 *  (the drawer renders those in a <pre>, scalars inline). */
export interface RawMetaEntry {
  key: string
  value: string
  pretty: boolean
}

/** Stable JSON for an arbitrary value: 2-space indent, sorted object keys so
 *  the output is deterministic (testable, copy-stable). Returns null for
 *  null/undefined/empty so callers can skip the row entirely. */
export function prettyJson(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value.trim().length === 0 ? null : value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    if (value.length === 0) return null
    return JSON.stringify(value, null, 2)
  }
  if (typeof value === 'object') {
    if (Object.keys(value as object).length === 0) return null
    return JSON.stringify(value, sortedReplacer(), 2)
  }
  return String(value)
}

/** JSON.stringify replacer that emits object keys in sorted order at every
 *  depth — deterministic output regardless of insertion order. */
function sortedReplacer(): (this: unknown, key: string, val: unknown) => unknown {
  return function (_key, val) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const obj = val as Record<string, unknown>
      const out: Record<string, unknown> = {}
      for (const k of Object.keys(obj).sort()) out[k] = obj[k]
      return out
    }
    return val
  }
}

/** True for values the drawer renders as a <pre> block (objects/arrays) vs
 *  inline scalars. */
function isPretty(value: unknown): boolean {
  return typeof value === 'object' && value !== null
}

/**
 * The drawer's meta table: the facet's top-level fields (id, status, parent,
 * owner, timestamps) followed by every entry in the `meta` bag in sorted key
 * order. Scalars come through inline; objects/arrays come through as pretty
 * JSON (`pretty: true`). Empty / null values are dropped so the table stays a
 * dense list of facts. `tenant` lives in meta and surfaces naturally.
 */
export function rawMetaEntries(facet: DagNode): RawMetaEntry[] {
  const out: RawMetaEntry[] = []
  const push = (key: string, raw: unknown): void => {
    const v = prettyJson(raw)
    if (v === null) return
    out.push({ key, value: v, pretty: isPretty(raw) })
  }

  push('id', facet.id)
  push('status', facet.status)
  push('parent_id', facet.parentId)
  push('owner', facet.owner)
  push('created_at', facet.createdAt)
  push('updated_at', facet.updatedAt)

  const meta = facet.meta ?? {}
  for (const key of Object.keys(meta).sort()) {
    push(key, meta[key])
  }
  return out
}

/**
 * The single text payload the copy button writes to the clipboard: the body
 * source verbatim under a `## body` heading, then a `## meta` heading with the
 * pretty JSON of the meta table (top-level fields + bag). A plain, greppable
 * dump — what you'd paste into a note or a prompt.
 */
export function rawCopyPayload(facet: DagNode): string {
  const entries = rawMetaEntries(facet)
  const metaObj: Record<string, unknown> = {}
  // Re-derive a faithful object from the source facet (not the stringified
  // table) so nested structures copy as real JSON, not double-escaped text.
  metaObj['id'] = facet.id
  metaObj['title'] = facet.title
  metaObj['status'] = facet.status
  if (facet.parentId) metaObj['parent_id'] = facet.parentId
  metaObj['owner'] = facet.owner
  metaObj['created_at'] = facet.createdAt
  metaObj['updated_at'] = facet.updatedAt
  const meta = facet.meta ?? {}
  for (const key of Object.keys(meta).sort()) {
    const v = meta[key]
    if (v === null || v === undefined) continue
    if (typeof v === 'string' && v.trim().length === 0) continue
    metaObj[key] = v
  }
  void entries // table is for the UI; payload re-derives from source
  const body = facet.body ?? ''
  return [
    `## ${facet.title}`,
    '',
    '## body',
    '',
    body,
    '',
    '## meta',
    '',
    JSON.stringify(metaObj, sortedReplacer(), 2),
    '',
  ].join('\n')
}
