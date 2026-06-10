// The Dossier — the app's PRIMARY destination (TE-8). Per-scope DOCUMENT
// page adopted from the bake-off winner (trak-gallery/designs/01-dossier.html):
// slim navigator (Workload root → scopes, status dots, collapsible, status-
// group filter footer), breadcrumbs, title header + status/id chip row,
// subtree progress bar, sticky section tabs, the facet BODY as the main
// content (markdown + mermaid), an auto-laid-out Execution DAG of the
// scope's children (dagre, pastel status nodes, distinct edge kinds, hover
// traces, click descends), the Sub-issues list in TE-6 resolution order,
// and a Dependencies prose block with clickable refs.
//
// Live data throughout: the shared WorkloadStore (facets, edges, blocked
// set) + InboxStore (urgent writes) — facet_updated echoes keep everything
// in sync, exactly like the canvas.

import { createSignal, createEffect, createMemo, For, Show, onCleanup } from 'solid-js'
import type { WorkloadStore } from '@core/workload-store'
import type { InboxStore } from '@core/inbox-store'
import type { TrakConnection } from '@core/connection'
import {
  renderableChildren,
  isMachineRequested,
  isUrgent,
  isTerminalStatus,
  childCount,
  type DagNode,
} from '@core/dag'
import {
  STATUS_GROUPS,
  STATUS_GROUP_IDS,
  statusGroup,
  statusHex,
  subtreeProgress,
  codeOf,
  shortId,
  layoutScopeDag,
  smoothPath,
  depGroups,
  hasAnyDeps,
  type StatusGroup,
  type DepRef,
  type ScopeDagEdge,
} from '@core/dossier'
import type { TrakEvent } from '../lib/trak/refs/types'
import { MarkdownBody } from './MarkdownBody'
import { NotesThread } from './NotesThread'

/** Edge-kind rendering table (the prototype's KIND map). */
const EDGE_KIND: Record<
  string,
  { stroke: string; dash: string; label: string; marker: string | null }
> = {
  depends_on: { stroke: '#8a93a6', dash: '', label: 'depends on', marker: 'dossier-arr-dep' },
  blocks: { stroke: '#e08585', dash: '', label: 'blocks', marker: 'dossier-arr-blk' },
  relates_to: { stroke: '#5b6475', dash: '5,4', label: 'relates', marker: null },
  duplicates: { stroke: '#c39ad6', dash: '2,4', label: 'duplicates', marker: 'dossier-arr-dup' },
}
const edgeKind = (kind: string) => EDGE_KIND[kind] ?? EDGE_KIND['relates_to']!

export function DossierView(props: {
  store: WorkloadStore
  conn: TrakConnection
  inbox?: InboxStore
}) {
  let mainEl: HTMLElement | undefined

  // The document: ?doc from the URL, the Workload root when absent.
  const docId = (): string | null => props.store.doc() ?? props.store.rootId()
  const isRoot = (): boolean => docId() !== null && docId() === props.store.rootId()

  // ── Fallback fetch for facets outside the loaded subtree (deep links) ────
  const [fetched, setFetched] = createSignal<DagNode | null>(null)
  const [fetchError, setFetchError] = createSignal<string | null>(null)

  const facet = createMemo<DagNode | null>(() => {
    const id = docId()
    if (!id) return null
    const inStore = props.store.node(id)
    if (inStore) return inStore
    const f = fetched()
    return f && f.id === id ? f : null
  })

  createEffect(() => {
    const id = docId()
    setFetchError(null)
    if (!id || props.store.node(id)) return
    let cancelled = false
    void (async () => {
      try {
        for await (const ev of props.conn.facet.get(id) as AsyncGenerator<TrakEvent>) {
          if (cancelled) return
          if (ev.type === 'facet_detail') {
            const f = ev.facet
            setFetched({
              id: f.id,
              title: f.title,
              status: f.status,
              parentId: f.parentId ?? null,
              body: f.body ?? null,
              meta: (f.meta ?? {}) as unknown as Record<string, unknown>,
              owner: f.owner,
              createdAt: f.createdAt,
              updatedAt: f.updatedAt,
            })
            return
          }
          if (ev.type === 'error') {
            setFetchError(ev.message)
            return
          }
        }
      } catch (err) {
        if (cancelled) return
        if (props.store.session.intercept(err)) return
        setFetchError(err instanceof Error ? err.message : String(err))
      }
    })()
    onCleanup(() => {
      cancelled = true
    })
  })

  // ── Derived document data ─────────────────────────────────────────────────
  const chain = createMemo<DagNode[]>(() => {
    const id = docId()
    return id && !isRoot() ? props.store.ancestry(id) : []
  })

  // Children in TE-6 resolution order (the index topo-orders siblings).
  const kids = createMemo<DagNode[]>(() => {
    const id = docId()
    const idx = props.store.index()
    if (!id || !idx) return []
    return renderableChildren(idx, id, props.store.showArchived())
  })

  const progress = createMemo(() => {
    const id = docId()
    const idx = props.store.index()
    if (!id || !idx) return { done: 0, total: 0 }
    return subtreeProgress(idx, id)
  })

  const pct = (): number => {
    const p = progress()
    return p.total > 0 ? Math.round((100 * p.done) / p.total) : 0
  }

  const subCount = (id: string): number => {
    const idx = props.store.index()
    return idx ? childCount(idx, id) : 0
  }

  /** TE-6 resolution marker: open work is blocked (open depends_on target)
   *  or ready; terminal + archived facets carry no marker. */
  const depState = (n: DagNode): 'ready' | 'blocked' | null => {
    const s = n.status.toLowerCase()
    if (s === 'archived' || isTerminalStatus(s)) return null
    return props.store.blocked().has(n.id) ? 'blocked' : 'ready'
  }

  // ── Status-group filter (the navigator footer chips) ──────────────────────
  const [activeGroups, setActiveGroups] = createSignal<Set<StatusGroup>>(
    new Set(STATUS_GROUP_IDS),
  )
  const passes = (n: DagNode): boolean => activeGroups().has(statusGroup(n.status))

  const toggleGroup = (g: StatusGroup): void => {
    const cur = new Set(activeGroups())
    if (cur.has(g) && cur.size === 1) {
      // Toggling off the last active group re-enables all (prototype rule).
      setActiveGroups(new Set(STATUS_GROUP_IDS))
      return
    }
    if (cur.has(g)) cur.delete(g)
    else cur.add(g)
    setActiveGroups(cur)
  }

  const groupCounts = createMemo<Record<StatusGroup, number>>(() => {
    const counts = { active: 0, queued: 0, done: 0, closed: 0, partial: 0 }
    const idx = props.store.index()
    if (!idx) return counts
    for (const [id, n] of idx.byId) {
      if (id === idx.rootId) continue
      counts[statusGroup(n.status)] += 1
    }
    return counts
  })

  const visKids = createMemo(() => kids().filter(passes))

  // ── Embedded Execution DAG (dagre over the scope's children) ─────────────
  const dagLayout = createMemo(() => layoutScopeDag(kids(), props.store.edges()))

  const [hoverId, setHoverId] = createSignal<string | null>(null)

  const hotEdges = createMemo<Set<string>>(() => {
    const h = hoverId()
    const lay = dagLayout()
    if (!h || !lay) return new Set<string>()
    const out = new Set<string>()
    for (const e of lay.edges) {
      if (e.fromId === h || e.toId === h) out.add(e.key)
    }
    return out
  })

  const hotNodes = createMemo<Set<string>>(() => {
    const h = hoverId()
    const lay = dagLayout()
    if (!h || !lay) return new Set<string>()
    const out = new Set<string>([h])
    for (const e of lay.edges) {
      if (e.fromId === h) out.add(e.toId)
      if (e.toId === h) out.add(e.fromId)
    }
    return out
  })

  // ── Dependencies prose (this node's own edges, every kind) ───────────────
  const deps = createMemo(() => {
    const id = docId()
    if (!id) return null
    return depGroups(id, props.store.edges(), (other) => !!props.store.node(other))
  })

  // ── Header toggles (TE-5 affordances) + archive ──────────────────────────
  const [actionError, setActionError] = createSignal<string | null>(null)
  const [confirmingArchive, setConfirmingArchive] = createSignal(false)
  createEffect(() => {
    docId() // reset transient state on navigation
    setActionError(null)
    setConfirmingArchive(false)
    setHoverId(null)
    if (mainEl) mainEl.scrollTop = 0
  })

  const machine = (): boolean => {
    const f = facet()
    return f ? isMachineRequested(f.meta) : false
  }

  const toggleMachine = async (): Promise<void> => {
    const f = facet()
    if (!f) return
    const want = !machine()
    setActionError(null)
    const attempt = async (): Promise<void> => {
      try {
        await props.store.setMachineRequest(f.id, want)
        if (!props.store.node(f.id)) {
          setFetched({ ...f, meta: { ...f.meta, machineRequest: want } })
        }
      } catch (err) {
        if (props.store.session.intercept(err, attempt)) return
        setActionError(err instanceof Error ? err.message : String(err))
      }
    }
    await attempt()
  }

  const urgent = (): boolean => {
    const f = facet()
    return f ? isUrgent(f.meta) : false
  }

  const toggleUrgent = async (): Promise<void> => {
    const f = facet()
    const inbox = props.inbox
    if (!f || !inbox) return
    const want = !urgent()
    setActionError(null)
    // Same write path as the panel/inbox (TE-5): one RPC, optimistic inbox
    // move, facet_updated forwarded into the DAG store.
    const ok = await inbox.setUrgent(f.id, want)
    if (ok) {
      if (!props.store.node(f.id)) {
        setFetched({ ...f, meta: { ...f.meta, priority: want ? 'urgent' : '' } })
      }
    } else {
      const st = inbox.urgentState(f.id)
      if (st.kind === 'error') setActionError(st.message)
    }
  }

  const doArchive = async (): Promise<void> => {
    const f = facet()
    if (!f) return
    setActionError(null)
    const attempt = async (): Promise<void> => {
      try {
        await props.store.archive(f.id)
        setConfirmingArchive(false)
        if (!props.store.node(f.id)) setFetched({ ...f, status: 'archived' })
      } catch (err) {
        if (props.store.session.intercept(err, attempt)) return
        setActionError(err instanceof Error ? err.message : String(err))
      }
    }
    await attempt()
  }

  // ── Navigation helpers ────────────────────────────────────────────────────
  const go = (id: string | null): void => props.store.openDossier(id)

  const scrollToSection = (sectionId: string): void => {
    document.getElementById(sectionId)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  // ── Navigator (Workload root → scopes) ────────────────────────────────────
  const [navCollapsed, setNavCollapsed] = createSignal(false)
  const rootTitle = (): string => {
    const rid = props.store.rootId()
    return (rid && props.store.node(rid)?.title) || 'Workload'
  }
  const navItems = createMemo<DagNode[]>(() => {
    const idx = props.store.index()
    const rid = props.store.rootId()
    if (!idx || !rid) return []
    return renderableChildren(idx, rid, props.store.showArchived())
  })

  const DepRefs = (p: { verb: string; refs: DepRef[] }) => (
    <Show when={p.refs.length > 0}>
      <div class="dossier-dep-group">
        <span class="dossier-dep-verb">
          {p.verb} ({p.refs.length})
        </span>
        <For each={p.refs}>
          {(r) => {
            const other = (): DagNode | undefined => props.store.node(r.otherId)
            return (
              <Show
                when={!r.external && other()}
                fallback={
                  <span class="dossier-ref ext" title="outside the Workload subtree">
                    <span class="dossier-dot" style={{ background: '#3a4154' }} />
                    {shortId(r.otherId)} (external)
                  </span>
                }
              >
                {(o) => (
                  <button
                    type="button"
                    class="dossier-ref"
                    data-ref-id={o().id}
                    title={o().title}
                    onClick={() => go(o().id)}
                  >
                    <span class="dossier-dot" style={{ background: statusHex(o().status) }} />
                    {codeOf(o().title)}
                  </button>
                )}
              </Show>
            )
          }}
        </For>
      </div>
    </Show>
  )

  return (
    <div class="dossier">
      {/* ── Slim navigator ─────────────────────────────────────────────── */}
      <aside class="dossier-nav">
        <nav class="dossier-nav-tree">
          <div class={`dossier-nav-root ${navCollapsed() ? 'collapsed' : ''}`}>
            <div class="dossier-nav-root-head">
              <button
                type="button"
                class="dossier-nav-chev"
                aria-label={navCollapsed() ? 'expand' : 'collapse'}
                onClick={() => setNavCollapsed(!navCollapsed())}
              >
                ▼
              </button>
              <button
                type="button"
                class={`dossier-nav-root-name ${isRoot() ? 'active' : ''}`}
                onClick={() => go(null)}
              >
                {codeOf(rootTitle())}
              </button>
              <span class="dossier-nav-count">{navItems().length}</span>
            </div>
            <Show when={!navCollapsed()}>
              <div class="dossier-nav-items">
                <For each={navItems()}>
                  {(n) => (
                    <button
                      type="button"
                      class={`dossier-nav-item ${docId() === n.id ? 'active' : ''}`}
                      data-nav-id={n.id}
                      title={n.title}
                      onClick={() => go(n.id)}
                    >
                      <span class="dossier-dot" style={{ background: statusHex(n.status) }} />
                      <span class="dossier-nav-label">{codeOf(n.title)}</span>
                      <Show when={subCount(n.id) > 0}>
                        <span class="dossier-nav-kids">{subCount(n.id)}</span>
                      </Show>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </nav>
        <div class="dossier-filters">
          <div class="dossier-filters-label">Status filter</div>
          <div class="dossier-chips-row">
            <For each={STATUS_GROUP_IDS}>
              {(g) => (
                <button
                  type="button"
                  class={`dossier-filter-chip ${activeGroups().has(g) ? 'on' : ''}`}
                  data-group={g}
                  onClick={() => toggleGroup(g)}
                >
                  <span class="dossier-dot" style={{ background: STATUS_GROUPS[g].hex }} />
                  {STATUS_GROUPS[g].label}
                  <span class="dossier-filter-n">{groupCounts()[g]}</span>
                </button>
              )}
            </For>
          </div>
        </div>
      </aside>

      {/* ── Document ───────────────────────────────────────────────────── */}
      <main class="dossier-main" ref={mainEl}>
        <Show
          when={props.store.rootState() === 'ready' || facet()}
          fallback={
            <div class="dossier-doc">
              <Show
                when={props.store.rootState() === 'error'}
                fallback={<p class="meta">discovering the Workload root…</p>}
              >
                <p class="error">{props.store.loadError()}</p>
              </Show>
            </div>
          }
        >
          <Show
            when={facet()}
            fallback={
              <div class="dossier-doc">
                <Show when={fetchError()} fallback={<p class="meta">loading…</p>}>
                  <p class="error">{fetchError()}</p>
                </Show>
              </div>
            }
          >
            {(f) => (
              <article class="dossier-doc">
                {/* breadcrumbs */}
                <nav class="dossier-crumbs">
                  <Show
                    when={!isRoot()}
                    fallback={<span class="here">{codeOf(rootTitle())}</span>}
                  >
                    <button type="button" class="crumb" onClick={() => go(null)}>
                      {codeOf(rootTitle())}
                    </button>
                    <For each={chain()}>
                      {(c, i) => (
                        <>
                          <span class="sep">/</span>
                          <Show
                            when={i() < chain().length - 1}
                            fallback={<span class="here">{codeOf(c.title)}</span>}
                          >
                            <button type="button" class="crumb" onClick={() => go(c.id)}>
                              {codeOf(c.title)}
                            </button>
                          </Show>
                        </>
                      )}
                    </For>
                  </Show>
                </nav>

                {/* header */}
                <h1 class="dossier-title">{f().title}</h1>
                <div class="dossier-chip-row">
                  <span
                    class="dossier-chip status"
                    style={{ background: statusHex(f().status) }}
                  >
                    {f().status}
                  </span>
                  <span class="dossier-chip">
                    <code>{shortId(f().id)}</code>
                  </span>
                  <span class="dossier-chip">
                    sub-issues <b>{kids().length}</b>
                  </span>
                  <Show when={!isRoot()}>
                    {/* TE-5: urgent + machine-request toggles live in the
                        header chip row; same write paths as the panel. */}
                    <button
                      type="button"
                      class={`dossier-chip dossier-toggle dossier-urgent-toggle ${urgent() ? 'on' : ''}`}
                      aria-pressed={urgent()}
                      disabled={!props.inbox || props.inbox.urgentState(f().id).kind === 'saving'}
                      title={
                        urgent()
                          ? 'urgent — pinned to the top of the inbox; click to clear'
                          : 'promote to urgent (pinned in the inbox)'
                      }
                      onClick={() => void toggleUrgent()}
                    >
                      ⚑ urgent
                    </button>
                    <button
                      type="button"
                      class={`dossier-chip dossier-toggle dossier-machine-toggle ${machine() ? 'on' : ''}`}
                      aria-pressed={machine()}
                      title={
                        machine()
                          ? 'requested for machine implementation — click to withdraw'
                          : 'request machine implementation'
                      }
                      onClick={() => void toggleMachine()}
                    >
                      ⚙ machine
                    </button>
                    <button
                      type="button"
                      class="dossier-chip dossier-open-canvas"
                      title="jump to the execution-DAG canvas focused on this node"
                      onClick={() => props.store.openInDag(f().id)}
                    >
                      ⤢ view on canvas
                    </button>
                  </Show>
                </div>
                <Show when={actionError()}>
                  <p class="error">{actionError()}</p>
                </Show>

                {/* subtree progress */}
                <Show when={progress().total > 0}>
                  <div class="dossier-progress">
                    <span>
                      {progress().done}/{progress().total} done in subtree
                    </span>
                    <div class="dossier-pbar">
                      <div style={{ width: `${pct()}%` }} />
                    </div>
                    <span>{pct()}%</span>
                  </div>
                </Show>

                {/* sticky section tabs */}
                <nav class="dossier-toc">
                  <button type="button" onClick={() => scrollToSection('dossier-sec-body')}>
                    Document
                  </button>
                  <button type="button" onClick={() => scrollToSection('dossier-sec-dag')}>
                    Execution DAG
                  </button>
                  <button type="button" onClick={() => scrollToSection('dossier-sec-subs')}>
                    Sub-issues
                  </button>
                  <button type="button" onClick={() => scrollToSection('dossier-sec-deps')}>
                    Dependencies
                  </button>
                  <button type="button" onClick={() => scrollToSection('dossier-sec-notes')}>
                    Notes
                  </button>
                </nav>

                {/* ── Body — the facet document (markdown + mermaid) ───── */}
                <section id="dossier-sec-body" class="dossier-section">
                  <div class="dossier-sec-head">
                    Document
                    <span class="hint">the facet body</span>
                  </div>
                  <Show when={f().body} fallback={<p class="dossier-empty">(no body)</p>}>
                    {(body) => <MarkdownBody source={body()} onNavigate={(fid) => go(fid)} />}
                  </Show>
                </section>

                {/* ── Execution DAG ────────────────────────────────────── */}
                <section id="dossier-sec-dag" class="dossier-section">
                  <div class="dossier-sec-head">
                    Execution DAG
                    <span class="hint">direct children &amp; their interdependencies</span>
                  </div>
                  <Show
                    when={dagLayout()}
                    fallback={
                      <p class="dossier-empty">Leaf node — no sub-issues to lay out.</p>
                    }
                  >
                    {(lay) => (
                      <>
                        <div class="dossier-dag-panel">
                          <svg
                            class={`dossier-dag ${hoverId() ? 'hovering' : ''}`}
                            width={lay().width}
                            height={lay().height}
                            viewBox={`0 0 ${lay().width} ${lay().height}`}
                          >
                            <defs>
                              <marker
                                id="dossier-arr-dep"
                                viewBox="0 0 10 10"
                                refX="9"
                                refY="5"
                                markerWidth="7"
                                markerHeight="7"
                                orient="auto-start-reverse"
                              >
                                <path d="M0,0L10,5L0,10z" fill="#8a93a6" />
                              </marker>
                              <marker
                                id="dossier-arr-blk"
                                viewBox="0 0 10 10"
                                refX="9"
                                refY="5"
                                markerWidth="7"
                                markerHeight="7"
                                orient="auto-start-reverse"
                              >
                                <path d="M0,0L10,5L0,10z" fill="#e08585" />
                              </marker>
                              <marker
                                id="dossier-arr-dup"
                                viewBox="0 0 10 10"
                                refX="9"
                                refY="5"
                                markerWidth="7"
                                markerHeight="7"
                                orient="auto-start-reverse"
                              >
                                <path d="M0,0L10,5L0,10z" fill="#c39ad6" />
                              </marker>
                            </defs>
                            {/* edges under the nodes */}
                            <For each={lay().edges}>
                              {(e: ScopeDagEdge) => {
                                const k = edgeKind(e.kind)
                                return (
                                  <g
                                    class={`dossier-edge ${hotEdges().has(e.key) ? 'hl' : ''}`}
                                    data-edge-from={e.fromId}
                                    data-edge-to={e.toId}
                                    data-edge-kind={e.kind}
                                  >
                                    <path
                                      class="line"
                                      d={smoothPath(e.points)}
                                      fill="none"
                                      stroke={k.stroke}
                                      stroke-width="1.4"
                                      stroke-dasharray={k.dash || undefined}
                                      marker-end={k.marker ? `url(#${k.marker})` : undefined}
                                    />
                                    <Show when={e.labelX !== null}>
                                      <text
                                        x={e.labelX!}
                                        y={e.labelY! + 3}
                                        text-anchor="middle"
                                      >
                                        {k.label}
                                      </text>
                                    </Show>
                                  </g>
                                )
                              }}
                            </For>
                            {/* nodes on top */}
                            <For each={lay().nodes}>
                              {(nd) => {
                                const n = (): DagNode | undefined =>
                                  props.store.node(nd.id)
                                const dim = (): boolean => {
                                  const f2 = n()
                                  return f2 ? !passes(f2) : false
                                }
                                const marker = (): string => {
                                  const f2 = n()
                                  if (!f2) return ''
                                  const d = depState(f2)
                                  return d === 'blocked' ? '⊘ ' : d === 'ready' ? '▸ ' : ''
                                }
                                return (
                                  <g
                                    class={`dossier-gnode ${dim() ? 'dimmed' : ''} ${
                                      hotNodes().has(nd.id) ? 'hl' : ''
                                    }`}
                                    data-dag-node={nd.id}
                                    onMouseEnter={() => setHoverId(nd.id)}
                                    onMouseLeave={() => setHoverId(null)}
                                    onClick={() => go(nd.id)}
                                  >
                                    <title>
                                      {n()?.title ?? nd.id} [{n()?.status ?? '?'}]
                                    </title>
                                    <rect
                                      x={nd.x}
                                      y={nd.y}
                                      width={nd.w}
                                      height={nd.h}
                                      rx="8"
                                      fill={statusHex(n()?.status ?? '')}
                                      stroke="rgba(0,0,0,.35)"
                                      stroke-width="1"
                                    />
                                    <For each={nd.lines}>
                                      {(line, i) => (
                                        <text
                                          x={nd.x + nd.w / 2}
                                          y={nd.y + 17 + i() * 14}
                                          text-anchor="middle"
                                          font-size="11"
                                          font-weight="600"
                                          fill="#111"
                                        >
                                          {line}
                                        </text>
                                      )}
                                    </For>
                                    <text
                                      x={nd.x + nd.w / 2}
                                      y={nd.y + nd.h - 7}
                                      text-anchor="middle"
                                      font-size="8.5"
                                      fill="#3d4450"
                                      letter-spacing=".05em"
                                    >
                                      {marker()}
                                      {(n()?.status ?? '').toUpperCase()}
                                      {subCount(nd.id) > 0 ? ` · ${subCount(nd.id)}` : ''}
                                    </text>
                                  </g>
                                )
                              }}
                            </For>
                          </svg>
                        </div>
                        <div class="dossier-dag-legend">
                          <span>
                            <svg width="26" height="8">
                              <line x1="0" y1="4" x2="26" y2="4" stroke="#8a93a6" stroke-width="1.6" />
                            </svg>{' '}
                            depends_on
                          </span>
                          <span>
                            <svg width="26" height="8">
                              <line x1="0" y1="4" x2="26" y2="4" stroke="#e08585" stroke-width="1.6" />
                            </svg>{' '}
                            blocks
                          </span>
                          <span>
                            <svg width="26" height="8">
                              <line
                                x1="0"
                                y1="4"
                                x2="26"
                                y2="4"
                                stroke="#5b6475"
                                stroke-width="1.6"
                                stroke-dasharray="5,4"
                              />
                            </svg>{' '}
                            relates_to
                          </span>
                          <span>
                            <svg width="26" height="8">
                              <line
                                x1="0"
                                y1="4"
                                x2="26"
                                y2="4"
                                stroke="#c39ad6"
                                stroke-width="1.6"
                                stroke-dasharray="2,4"
                              />
                            </svg>{' '}
                            duplicates
                          </span>
                          <span class="dossier-legend-hint">
                            hover a node to trace its edges · click to open
                          </span>
                        </div>
                      </>
                    )}
                  </Show>
                </section>

                {/* ── Sub-issues (TE-6 resolution order) ───────────────── */}
                <section id="dossier-sec-subs" class="dossier-section">
                  <div class="dossier-sec-head">
                    Sub-issues
                    <span class="hint">
                      {visKids().length} of {kids().length} shown · dependency order
                    </span>
                  </div>
                  <Show
                    when={kids().length > 0}
                    fallback={<p class="dossier-empty">No sub-issues.</p>}
                  >
                    <div class="dossier-sub-list">
                      <For each={visKids()}>
                        {(k) => {
                          const kp = () => {
                            const idx = props.store.index()
                            return idx ? subtreeProgress(idx, k.id) : { done: 0, total: 0 }
                          }
                          return (
                            <button
                              type="button"
                              class={`dossier-sub-row ${isUrgent(k.meta) ? 'urgent' : ''}`}
                              data-sub-id={k.id}
                              onClick={() => go(k.id)}
                            >
                              <span
                                class="dossier-dot"
                                style={{ background: statusHex(k.status) }}
                                title={k.status}
                              />
                              <Show when={depState(k)}>
                                {(dep) => (
                                  <span
                                    class={`dossier-dep-marker ${dep()}`}
                                    title={
                                      dep() === 'blocked'
                                        ? 'blocked — waiting on open dependencies'
                                        : 'ready — dependencies resolved'
                                    }
                                  >
                                    {dep() === 'blocked' ? '⊘' : '▸'}
                                  </span>
                                )}
                              </Show>
                              <span class="dossier-sub-title">{k.title}</span>
                              <span class="dossier-sub-sid">{shortId(k.id)}</span>
                              <Show when={subCount(k.id) > 0}>
                                <span class="dossier-sub-kbadge">{subCount(k.id)} sub</span>
                              </Show>
                              <span class="dossier-sub-prog">
                                {kp().total > 0 ? `${kp().done}/${kp().total}` : '—'}
                              </span>
                              <span class="dossier-sub-stat">{k.status}</span>
                            </button>
                          )
                        }}
                      </For>
                      <Show when={kids().length - visKids().length > 0}>
                        <div class="dossier-hidden-note">
                          {kids().length - visKids().length} sub-issue
                          {kids().length - visKids().length > 1 ? 's' : ''} hidden by status
                          filter
                        </div>
                      </Show>
                    </div>
                  </Show>
                </section>

                {/* ── Dependencies prose ───────────────────────────────── */}
                <section id="dossier-sec-deps" class="dossier-section">
                  <div class="dossier-sec-head">
                    Dependencies
                    <span class="hint">this node's own edges</span>
                  </div>
                  <Show
                    when={deps() && hasAnyDeps(deps()!)}
                    fallback={
                      <p class="dossier-empty">No dependency edges on this node.</p>
                    }
                  >
                    <div class="dossier-dep-block">
                      <DepRefs verb="Blocked by" refs={deps()!.blockedBy} />
                      <DepRefs verb="Depends on" refs={deps()!.dependsOn} />
                      <DepRefs verb="Blocks" refs={deps()!.blocks} />
                      <DepRefs verb="Needed by" refs={deps()!.neededBy} />
                      <DepRefs verb="Relates to" refs={deps()!.relates} />
                      <DepRefs verb="Duplicates" refs={deps()!.duplicates} />
                    </div>
                  </Show>
                </section>

                {/* ── Notes (discuss thread, below the body sections) ──── */}
                <section id="dossier-sec-notes" class="dossier-section">
                  <NotesThread store={props.store} conn={props.conn} facetId={docId} />
                </section>

                {/* ── Archive ──────────────────────────────────────────── */}
                <Show when={!isRoot()}>
                  <section class="dossier-section dag-archive">
                    <Show
                      when={f().status.toLowerCase() !== 'archived'}
                      fallback={<p class="meta">this facet is archived</p>}
                    >
                      <Show
                        when={confirmingArchive()}
                        fallback={
                          <button
                            type="button"
                            class="dag-archive-btn"
                            onClick={() => setConfirmingArchive(true)}
                          >
                            archive…
                          </button>
                        }
                      >
                        <span class="meta">archive this facet (and hide its subtree)?</span>
                        <button
                          type="button"
                          class="dag-archive-btn confirm"
                          onClick={() => void doArchive()}
                        >
                          confirm archive
                        </button>
                        <button type="button" onClick={() => setConfirmingArchive(false)}>
                          cancel
                        </button>
                      </Show>
                    </Show>
                  </section>
                </Show>
              </article>
            )}
          </Show>
        </Show>
      </main>
    </div>
  )
}
