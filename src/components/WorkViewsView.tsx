// TE-23 — the filterable work-views surface that replaces the pending-count
// inbox. A lens switcher (Decisions / Active / Blocked / Pending, extensible)
// over the tenant-wide work; Decisions carries a "needs you" sub-filter; the
// Pending lens keeps the old ratification approve (routed through the existing
// InboxStore so the write semantics — optimistic, session-park, writeDenied —
// are unchanged).
//
// All filtering is pure (core/work-views.ts); this component is presentation
// + the two writes that already existed (approve on Pending, openInDag nav).

import { For, Show, createMemo } from 'solid-js'
import type { WorkViewsStore } from '@core/work-views-store'
import type { InboxStore } from '@core/inbox-store'
import type { WorkloadStore } from '@core/workload-store'
import { WORK_LENSES, LENS_LABELS, type WorkItem, type WorkLens } from '@core/work-views'
import { shortId, shortDate } from '@core/inbox'

export interface WorkViewsViewProps {
  work: WorkViewsStore
  /** The Pending lens reuses the existing approve machinery. */
  inbox: InboxStore
  store: WorkloadStore
}

export function WorkViewsView(props: WorkViewsViewProps) {
  const work = props.work

  const countFor = (l: WorkLens): number => {
    const c = work.counts()
    return c[l]
  }

  const rows = createMemo<WorkItem[]>(() => work.rows())

  const writeHint = (): string | undefined => props.inbox.writeDenied() ?? undefined

  const Row = (item: WorkItem) => {
    const state = () => props.inbox.rowState(item.id)
    const approved = () => state().kind === 'approved'
    return (
      <div
        class={`workv-row ${approved() ? 'is-approved' : ''}`}
        data-facet-id={item.id}
        onClick={() => props.store.openInDag(item.id)}
        title="open in the dossier / DAG"
      >
        <span class={`workv-status st-${item.status.toLowerCase()}`}>{item.status}</span>
        <span class="workv-title">{item.title}</span>
        <span class="workv-id">{shortId(item.id)}</span>
        <For each={item.tags.slice(0, 4)}>{(t) => <span class="chip chip-tag">{t}</span>}</For>
        <Show when={item.needs}>
          <span class="chip chip-needs">needs: {item.needs}</span>
        </Show>
        <span class="workv-date">{shortDate(item.createdAt)}</span>
        {/* Pending lens keeps the ratify approve. */}
        <Show when={work.lens() === 'pending'}>
          <Show
            when={!approved()}
            fallback={<span class="badge badge-ready">ready</span>}
          >
            <button
              type="button"
              class="workv-approve"
              disabled={!!props.inbox.writeDenied() || state().kind === 'approving'}
              title={writeHint() ?? 'set status to ready'}
              onClick={(ev) => {
                ev.stopPropagation()
                void props.inbox.approve(item.id)
              }}
            >
              {state().kind === 'approving' ? 'approving…' : '✓ approve'}
            </button>
          </Show>
        </Show>
      </div>
    )
  }

  return (
    <div class="workv-view">
      <div class="workv-toolbar">
        {/* The lens switcher — extensible: WORK_LENSES drives the pills. */}
        <div class="workv-switcher" role="tablist" aria-label="work view">
          <For each={WORK_LENSES}>
            {(l) => (
              <button
                type="button"
                role="tab"
                aria-selected={work.lens() === l}
                class={`workv-lens ${work.lens() === l ? 'active' : ''}`}
                onClick={() => work.setLens(l)}
              >
                {LENS_LABELS[l]}
                <span class="workv-lens-count">{countFor(l)}</span>
              </button>
            )}
          </For>
        </div>
        {/* Decisions sub-filter: Needs you. */}
        <Show when={work.lens() === 'decisions'}>
          <button
            type="button"
            class={`workv-subfilter ${work.needsYouOnly() ? 'active' : ''}`}
            aria-pressed={work.needsYouOnly()}
            title="only decisions waiting on a human (meta.needs == human)"
            onClick={() => work.setNeedsYouOnly(!work.needsYouOnly())}
          >
            Needs you
            <span class="workv-lens-count">{work.counts().needsYou}</span>
          </button>
        </Show>
        <button
          type="button"
          class="workv-refresh"
          onClick={() => void work.refresh()}
          disabled={work.loading()}
        >
          {work.loading() ? 'loading…' : 'refresh'}
        </button>
        <Show when={work.lens() === 'blocked' && work.edgesLoading()}>
          <span class="workv-edges-loading">resolving dependencies…</span>
        </Show>
        <span class="workv-total">{rows().length} shown</span>
      </div>

      <Show when={props.inbox.writeDenied()}>
        <div class="inbox-banner error">approvals disabled — {props.inbox.writeDenied()}</div>
      </Show>
      <Show when={work.loadError()}>
        <div class="inbox-banner error">{work.loadError()}</div>
      </Show>
      <Show when={work.loading()}>
        <div class="inbox-banner">loading work…</div>
      </Show>

      <div class="workv-rows">
        <For each={rows()}>{(item) => Row(item)}</For>
        <Show when={!work.loading() && rows().length === 0}>
          <div class="inbox-empty">
            <p class="inbox-all-clear">
              {work.lens() === 'decisions'
                ? work.needsYouOnly()
                  ? 'no decisions are waiting on you'
                  : 'no open decisions'
                : work.lens() === 'active'
                  ? 'nothing picked up right now'
                  : work.lens() === 'blocked'
                    ? 'nothing blocked'
                    : work.lens() === 'urgent'
                      ? 'nothing flagged urgent'
                      : 'nothing pending'}
            </p>
          </div>
        </Show>
      </div>
    </div>
  )
}
