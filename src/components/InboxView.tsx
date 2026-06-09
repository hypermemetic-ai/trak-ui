import { For, Show, createSignal, createMemo } from 'solid-js'
import type { InboxStore } from '@core/inbox-store'
import type { PendingItem, InboxGroup } from '@core/inbox'
import { shortId, shortDate } from '@core/inbox'
import { MarkdownBody } from './MarkdownBody'

export interface InboxViewProps {
  inbox: InboxStore
  /** Open a facet in the detail panel (UUID links inside bodies). */
  onNavigate?: (facetId: string) => void
}

/**
 * Approval inbox — every status=pending facet, grouped by the root epic it
 * sits under. Approving flips status to exactly "ready": this is the human
 * approval gate, so the buttons are deliberately explicit (per-facet approve,
 * per-group approve-subtree behind a count-confirm).
 */
export function InboxView(props: InboxViewProps) {
  const inbox = props.inbox

  // Collapsed-by-default groups keep 27 groups / ~456 rows scannable.
  const [expanded, setExpanded] = createSignal<Set<string>>(new Set())
  const [openBody, setOpenBody] = createSignal<string | null>(null)
  // Group id with an armed (awaiting confirm) approve-subtree button.
  const [confirming, setConfirming] = createSignal<string | null>(null)

  const toggleGroup = (id: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    setConfirming(null)
  }

  const toggleBody = (id: string): void => {
    setOpenBody((cur) => (cur === id ? null : id))
  }

  const totalShown = createMemo(() =>
    inbox.groups().reduce((n, g) => n + g.items.length, 0),
  )

  const writeHint = (): string | undefined => inbox.writeDenied() ?? undefined

  const GroupHeader = (g: InboxGroup) => {
    const pendingInGroup = (): PendingItem[] => inbox.subtreeOf(g.rootId)
    const progress = (): { done: number; total: number; failures: string[] } | null => {
      const p = inbox.bulkProgress()
      return p && p.scopeId === g.rootId ? p : null
    }
    return (
      <header class="inbox-group-header">
        <button
          type="button"
          class="inbox-group-toggle"
          onClick={() => toggleGroup(g.rootId)}
          aria-expanded={expanded().has(g.rootId)}
        >
          <span class="chevron">{expanded().has(g.rootId) ? '▾' : '▸'}</span>
          <span class="inbox-group-title">{g.rootTitle}</span>
          <span class="inbox-group-count">{g.items.length}</span>
        </button>
        <Show when={progress()}>
          {(p) => (
            <span
              class={`inbox-bulk-progress ${p().failures.length > 0 ? 'has-failures' : ''}`}
            >
              {p().done < p().total
                ? `approving ${p().done}/${p().total}…`
                : p().failures.length > 0
                  ? `${p().failures.length}/${p().total} failed`
                  : null}
            </span>
          )}
        </Show>
        <Show
          when={confirming() === g.rootId}
          fallback={
            <button
              type="button"
              class="inbox-approve-all"
              disabled={!!inbox.writeDenied() || pendingInGroup().length === 0}
              title={writeHint()}
              onClick={() => setConfirming(g.rootId)}
            >
              approve all
            </button>
          }
        >
          <span class="inbox-confirm">
            Approve {pendingInGroup().length} facets under {g.rootTitle}?
            <button
              type="button"
              class="confirm-yes"
              onClick={() => {
                setConfirming(null)
                void inbox.approveSubtree(g.rootId)
              }}
            >
              approve {pendingInGroup().length}
            </button>
            <button type="button" class="confirm-no" onClick={() => setConfirming(null)}>
              cancel
            </button>
          </span>
        </Show>
      </header>
    )
  }

  const Row = (item: PendingItem) => {
    const state = () => inbox.rowState(item.id)
    return (
      <div
        class={`inbox-row ${state().kind === 'approved' ? 'is-approved' : ''}`}
        data-facet-id={item.id}
      >
        <div class="inbox-row-main" onClick={() => toggleBody(item.id)}>
          <span class="inbox-row-title">{item.title}</span>
          <span class="inbox-row-id">{shortId(item.id)}</span>
          <Show when={item.priority}>
            <span class={`chip chip-priority chip-priority-${item.priority}`}>
              {item.priority}
            </span>
          </Show>
          <For each={item.tags}>{(t) => <span class="chip chip-tag">{t}</span>}</For>
          <span class="inbox-row-date">{shortDate(item.createdAt)}</span>
          <Show
            when={state().kind !== 'approved'}
            fallback={<span class="badge badge-ready">ready</span>}
          >
            <button
              type="button"
              class="inbox-approve"
              disabled={!!inbox.writeDenied() || state().kind === 'approving'}
              title={writeHint() ?? 'set status to ready'}
              onClick={(ev) => {
                ev.stopPropagation()
                void inbox.approve(item.id)
              }}
            >
              ✓ approve
            </button>
          </Show>
        </div>
        <Show when={state().kind === 'error'}>
          <div class="inbox-row-error">
            {(state() as { kind: 'error'; message: string }).message}
            <button
              type="button"
              class="inbox-retry"
              disabled={!!inbox.writeDenied()}
              title={writeHint()}
              onClick={() => void inbox.approve(item.id)}
            >
              retry
            </button>
          </div>
        </Show>
        <Show when={openBody() === item.id}>
          <div class="inbox-row-body">
            <Show when={item.body} fallback={<p class="meta">(no body)</p>}>
              {(body) => <MarkdownBody source={body()} onNavigate={props.onNavigate} />}
            </Show>
          </div>
        </Show>
      </div>
    )
  }

  return (
    <div class="inbox-view">
      <div class="inbox-toolbar">
        <input
          type="text"
          class="inbox-filter-text"
          placeholder="filter by title…"
          value={inbox.textFilter()}
          onInput={(e) => inbox.setTextFilter(e.currentTarget.value)}
        />
        <select
          class="inbox-filter-tag"
          value={inbox.tagFilter()}
          onChange={(e) => inbox.setTagFilter(e.currentTarget.value)}
        >
          <option value="">all tags</option>
          <For each={inbox.tags()}>{(t) => <option value={t}>{t}</option>}</For>
        </select>
        <button
          type="button"
          class="inbox-sort"
          onClick={() => inbox.setSort(inbox.sort() === 'newest' ? 'oldest' : 'newest')}
          title="toggle sort order"
        >
          {inbox.sort() === 'newest' ? 'recent first ↓' : 'oldest first ↑'}
        </button>
        <button
          type="button"
          class="inbox-refresh"
          onClick={() => void inbox.refresh()}
          disabled={inbox.loading()}
        >
          refresh
        </button>
        <span class="inbox-total">
          {inbox.pendingCount()} pending
          <Show when={totalShown() !== inbox.items().length}>
            {' '}
            · {totalShown()} shown
          </Show>
        </span>
      </div>

      <Show when={inbox.writeDenied()}>
        <div class="inbox-banner error">
          approvals disabled — {inbox.writeDenied()}
        </div>
      </Show>
      <Show when={inbox.loadError()}>
        <div class="inbox-banner error">{inbox.loadError()}</div>
      </Show>
      <Show when={inbox.loading()}>
        <div class="inbox-banner">loading pending facets…</div>
      </Show>

      <div class="inbox-groups">
        <For each={inbox.groups()}>
          {(g) => (
            <section class="inbox-group">
              {GroupHeader(g)}
              <Show when={expanded().has(g.rootId)}>
                <div class="inbox-rows">
                  <For each={g.items}>{(item) => Row(item)}</For>
                </div>
              </Show>
            </section>
          )}
        </For>
        <Show when={!inbox.loading() && inbox.groups().length === 0}>
          <div class="inbox-empty">
            {inbox.items().length === 0
              ? 'queue is clear — nothing pending'
              : 'no pending facets match the current filter'}
          </div>
        </Show>
      </div>
    </div>
  )
}
