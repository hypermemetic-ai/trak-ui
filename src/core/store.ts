// Framework-agnostic reactive store using the observer pattern.
//
// SolidJS, React, Svelte etc. wrap this with their own reactivity primitives.
// The store owns:
//   - navigation state (current facet, breadcrumbs)
//   - a small data cache (children, details)
//   - auth state (token, user)
//
// All async actions go through a TrakConnection and notify() listeners on
// completion. There is no fine-grained signal — listeners re-read the bits
// they care about. The framework binding decorates this with finer reactivity.

import type { TrakConnection } from './connection'
import type {
  BreadcrumbEntry,
  FacetSummary,
  UserInfo,
} from './types'
import type { Facet, TrakEvent } from '../lib/trak/refs/types'

type Listener = () => void

export class TrakStore {
  private listeners = new Set<Listener>()
  private conn: TrakConnection | null = null

  // Navigation
  currentId: string | null = null
  breadcrumbs: BreadcrumbEntry[] = []

  // Caches keyed by parent ID ("__root__" for top-level)
  children = new Map<string, FacetSummary[]>()
  details = new Map<string, Facet>()

  // Auth
  token: string | null = null
  user: UserInfo | null = null

  // Loading flags (string keys so callers can show per-region spinners)
  loading = new Set<string>()
  lastError: string | null = null

  setConnection(conn: TrakConnection | null): void {
    this.conn = conn
    this.notify()
  }

  setAuth(token: string | null, user: UserInfo | null): void {
    this.token = token
    this.user = user
    this.notify()
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  notify(): void {
    for (const l of this.listeners) l()
  }

  // ─── Actions ────────────────────────────────────────────────────────────

  async loadChildren(parentId: string | null): Promise<void> {
    if (!this.conn) return
    const key = parentId ?? '__root__'
    this.loading.add(`children:${key}`)
    this.notify()
    try {
      const out: FacetSummary[] = []
      for await (const ev of this.conn.facet.list(parentId ?? null)) {
        const summary = trakEventToSummary(ev)
        if (summary) out.push(summary)
      }
      this.children.set(key, out)
      this.lastError = null
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
    } finally {
      this.loading.delete(`children:${key}`)
      this.notify()
    }
  }

  async navigate(id: string | null): Promise<void> {
    this.currentId = id
    if (id === null) {
      this.breadcrumbs = []
    }
    this.notify()
    await this.loadChildren(id)
  }

  clear(): void {
    this.currentId = null
    this.breadcrumbs = []
    this.children.clear()
    this.details.clear()
    this.token = null
    this.user = null
    this.loading.clear()
    this.lastError = null
    this.notify()
  }
}

/** Pull a FacetSummary out of any TrakEvent that carries one. */
function trakEventToSummary(ev: TrakEvent): FacetSummary | null {
  switch (ev.type) {
    case 'facet_summary':
      return {
        id: ev.id,
        title: ev.title,
        status: ev.status,
        depth: ev.depth,
        childCount: ev.childCount,
      }
    case 'facet_created':
    case 'facet_updated':
    case 'facet_detail':
      return {
        id: ev.facet.id,
        title: ev.facet.title,
        status: ev.facet.status,
        depth: 0,
        childCount: 0,
      }
    default:
      return null
  }
}
