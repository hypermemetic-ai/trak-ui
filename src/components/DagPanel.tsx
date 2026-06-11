// Side panel for the selected facet — markdown body, ancestry, notes
// (discuss hub), machine-request switch, archive. Sticky across selections:
// it's driven by ?sel= in the store, exactly like the pre-dag detail panel.
//
// Auth posture (defect ae351b42-586a-40d9-b83f-d52a787b7234): every write
// here is a self-retrying attempt — an auth-required failure is routed to
// store.session (the app-level banner + retry queue) and NEVER rendered as
// the raw backend string. After re-login the parked attempt re-runs, so a
// typed note posts without retyping.

import { createSignal, createEffect, createMemo, For, Show, onCleanup } from 'solid-js'
import type { WorkloadStore } from '@core/workload-store'
import type { InboxStore } from '@core/inbox-store'
import type { TrakConnection } from '@core/connection'
import {
  isMachineRequested,
  isUrgent,
  isTerminalStatus,
  renderableChildren,
  statusClass,
  type DagNode,
} from '@core/dag'
import type { TrakEvent } from '../lib/trak/refs/types'
import { MarkdownBody } from './MarkdownBody'
import { NotesThread } from './NotesThread'

export function DagPanel(props: {
  store: WorkloadStore
  conn: TrakConnection
  /** When provided, pending facets get an approve affordance that reuses
   *  the inbox's store action (optimistic + session-interceptor routed). */
  inbox?: InboxStore
}) {
  const id = (): string | null => props.store.selected()

  // Fallback fetch for facets outside the loaded subtree (stale deep links).
  const [fetched, setFetched] = createSignal<DagNode | null>(null)
  const [fetchError, setFetchError] = createSignal<string | null>(null)

  const facet = createMemo<DagNode | null>(() => {
    const sel = id()
    if (!sel) return null
    const inStore = props.store.node(sel)
    if (inStore) return inStore
    const f = fetched()
    return f && f.id === sel ? f : null
  })

  createEffect(() => {
    const sel = id()
    setFetchError(null)
    if (!sel || props.store.node(sel)) return
    let cancelled = false
    void (async () => {
      try {
        for await (const ev of props.conn.facet.get(sel) as AsyncGenerator<TrakEvent>) {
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

  // ── Machine request + archive ─────────────────────────────────────────────
  const [actionError, setActionError] = createSignal<string | null>(null)
  const [confirmingArchive, setConfirmingArchive] = createSignal(false)
  createEffect(() => {
    id() // reset transient action state on selection change
    setConfirmingArchive(false)
    setActionError(null)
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
        // Keep the fallback copy in sync when the facet lives outside the store.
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

  // ── Urgent promotion (TE-5) — beside the machine-request switch ──────────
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
    // The write path is the inbox store's setUrgent: one RPC, optimistic
    // inbox move, facet_updated forwarded into the DAG store. Auth bounces
    // park on the session queue inside setUrgent.
    const ok = await inbox.setUrgent(f.id, want)
    if (ok) {
      // Keep the fallback copy in sync when the facet lives outside the store.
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

  // ── Approve (pending -> ready), shared with the inbox ────────────────────
  const doApprove = async (): Promise<void> => {
    const f = facet()
    const inbox = props.inbox
    if (!f || !inbox) return
    const ok = await inbox.approve(f.id)
    // In-store facets update via the inbox's facet_updated -> applyFacet
    // wiring; the fetched fallback copy is patched here.
    if (ok && !props.store.node(f.id)) setFetched({ ...f, status: 'ready' })
  }

  const chain = createMemo<DagNode[]>(() => {
    const sel = id()
    return sel ? props.store.ancestry(sel) : []
  })

  // Root-aware crumb head (TE-11): ancestry excludes the WORKLOAD root but
  // includes any other tree's root as its first entry — that root becomes
  // the crumb head; Workload stays the implicit head for its own tree.
  const headRoot = createMemo<DagNode | null>(() => {
    const head = chain()[0]
    return head && !head.parentId ? head : null
  })
  const crumbTail = createMemo<DagNode[]>(() =>
    headRoot() ? chain().slice(1) : chain(),
  )
  const crumbRootTitle = (): string => {
    const h = headRoot()
    if (h) return h.title.length > 28 ? h.title.slice(0, 27) + '…' : h.title
    const rid = props.store.rootId()
    return (rid && props.store.node(rid)?.title) || 'Workload'
  }

  // ── Children, dependency-first (TE-6) ─────────────────────────────────────
  // The index already orders siblings topologically (dependencies before
  // dependents, createdAt tiebreak) — this list renders that resolution
  // order with a ready/blocked marker per open child.
  const kids = createMemo<DagNode[]>(() => {
    const sel = id()
    const idx = props.store.index()
    if (!sel || !idx) return []
    return renderableChildren(idx, sel, props.store.showArchived())
  })

  const childDepState = (k: DagNode): 'ready' | 'blocked' | null => {
    const s = k.status.toLowerCase()
    if (s === 'archived' || isTerminalStatus(s)) return null
    return props.store.blocked().has(k.id) ? 'blocked' : 'ready'
  }

  return (
    <Show when={id()}>
      <aside class="dag-panel">
        <button
          type="button"
          class="dag-panel-close"
          aria-label="close panel"
          onClick={() => props.store.setSelected(null)}
        >
          ×
        </button>

        {/* Ancestry line: tree-rooted chain, every ancestor selectable. */}
        <nav class="dag-panel-crumb">
          <span class="crumb-root">{crumbRootTitle()}</span>
          <For each={crumbTail()}>
            {(n, i) => (
              <>
                <span class="sep">/</span>
                <button
                  type="button"
                  class="crumb"
                  disabled={i() === crumbTail().length - 1}
                  onClick={() => props.store.setSelected(n.id)}
                >
                  {n.title.length > 28 ? n.title.slice(0, 27) + '…' : n.title}
                </button>
              </>
            )}
          </For>
        </nav>

        <Show
          when={facet()}
          fallback={
            <Show when={fetchError()} fallback={<p class="meta">loading…</p>}>
              <p class="error">{fetchError()}</p>
            </Show>
          }
        >
          {(f) => (
            <>
              <h2 class="dag-panel-title">{f().title}</h2>
              <div class="dag-panel-meta">
                <span class={`badge ${statusClass(f().status)}`}>{f().status}</span>
                <span class="meta">owner: {f().owner}</span>
                <Show when={props.inbox && f().status.toLowerCase() === 'pending'}>
                  <button
                    type="button"
                    class="inbox-approve dag-panel-approve"
                    disabled={
                      !!props.inbox!.writeDenied() ||
                      props.inbox!.rowState(f().id).kind === 'approving'
                    }
                    title={props.inbox!.writeDenied() ?? 'approve: set status to ready'}
                    onClick={() => void doApprove()}
                  >
                    {props.inbox!.rowState(f().id).kind === 'approving'
                      ? 'approving…'
                      : '✓ approve'}
                  </button>
                </Show>
              </div>

              {/* Machine-request switch. The USER flipping this is the
                  authorization for a machine to pick up the work. */}
              <label class="dag-machine-row">
                <input
                  type="checkbox"
                  checked={machine()}
                  onChange={() => void toggleMachine()}
                />
                <span class="dag-machine-label">
                  ⚙ requested for machine implementation
                </span>
              </label>

              {/* Urgent switch (TE-5). Promotes the facet into the inbox's
                  pinned URGENT section; clearing returns it to its group. */}
              <Show when={props.inbox}>
                <label class="dag-urgent-row">
                  <input
                    type="checkbox"
                    checked={urgent()}
                    disabled={props.inbox!.urgentState(f().id).kind === 'saving'}
                    onChange={() => void toggleUrgent()}
                  />
                  <span class="dag-machine-label">
                    ⚑ urgent — pinned to the top of the inbox
                  </span>
                </label>
              </Show>

              <Show when={actionError()}>
                <p class="error">{actionError()}</p>
              </Show>

              {/* Children in resolution order (TE-6): dependencies first,
                  dependents after; ⊘ = blocked by an open dependency,
                  ▸ = ready/next. */}
              <Show when={kids().length > 0}>
                <section class="dag-panel-children">
                  <h3>
                    children <span class="meta">(dependency order)</span>
                  </h3>
                  <ol class="dag-child-list">
                    <For each={kids()}>
                      {(k) => (
                        <li>
                          <button
                            type="button"
                            class="dag-panel-child"
                            data-child-id={k.id}
                            onClick={() => props.store.setSelected(k.id)}
                          >
                            <span
                              class={`dag-child-dot ${statusClass(k.status)}`}
                              title={k.status}
                            />
                            <Show when={childDepState(k)}>
                              {(dep) => (
                                <span
                                  class={`dag-dep ${dep()}`}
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
                            <span class="dag-child-title">{k.title}</span>
                          </button>
                        </li>
                      )}
                    </For>
                  </ol>
                </section>
              </Show>

              <Show when={f().body} fallback={<p class="meta">(no body)</p>}>
                {(body) => (
                  <MarkdownBody
                    source={body()}
                    onNavigate={(fid) => props.store.setSelected(fid)}
                  />
                )}
              </Show>

              {/* Notes — trak's discuss hub (threaded comments on facets). */}
              <NotesThread store={props.store} conn={props.conn} facetId={id} />

              {/* Archive */}
              <section class="dag-archive">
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
            </>
          )}
        </Show>
      </aside>
    </Show>
  )
}
