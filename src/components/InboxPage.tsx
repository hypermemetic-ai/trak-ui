// Inbox — the daily driver and DEFAULT landing destination. The approval
// queue (every status=pending facet, grouped by root epic) promoted out of
// the old ScopeView tab set onto its own full-width route, with a shared
// detail panel on the right and keyboard driving:
//
//   j / k   move the row cursor (groups auto-expand as the cursor enters)
//   enter   open the cursor row in the detail panel
//   a       approve the cursor row
//   esc     close the detail panel
//
// Approve / approve-subtree / writeDenied / bulk progress semantics are
// exactly as built in the approval-inbox epic (InboxStore is the contract).

import { For, Show, createSignal, createMemo, createEffect, onMount, onCleanup } from 'solid-js'
import type { InboxStore } from '@core/inbox-store'
import type { ScopeStore } from '@core/scope-store'
import type { TrakConnection } from '@core/connection'
import type { PendingItem, InboxGroup } from '@core/inbox'
import { shortId, shortDate } from '@core/inbox'
import { DetailPanel } from './DetailPanel'

export interface InboxPageProps {
  inbox: InboxStore
  store: ScopeStore
  conn: TrakConnection
}

export function InboxPage(props: InboxPageProps) {
  const inbox = props.inbox
  const store = props.store

  // Collapsed-by-default groups keep 27 groups / ~456 rows scannable.
  const [expanded, setExpanded] = createSignal<Set<string>>(new Set())
  // Group id with an armed (awaiting confirm) approve-subtree button.
  const [confirming, setConfirming] = createSignal<string | null>(null)
  // Keyboard row cursor (facet id). Independent of the selection so you can
  // walk the queue without opening every body.
  const [cursor, setCursor] = createSignal<string | null>(null)

  const toggleGroup = (id: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    setConfirming(null)
  }

  const expandGroup = (id: string): void => {
    setExpanded((prev) => {
      if (prev.has(id)) return prev
      const next = new Set(prev)
      next.add(id)
      return next
    })
  }

  const totalShown = createMemo(() =>
    inbox.groups().reduce((n, g) => n + g.items.length, 0),
  )

  /** All rows in display order — the cursor's traversal space. */
  const allRows = createMemo<PendingItem[]>(() =>
    inbox.groups().flatMap((g) => g.items),
  )

  const moveCursor = (delta: 1 | -1): void => {
    const rows = allRows()
    if (rows.length === 0) return
    const cur = cursor()
    let idx = cur ? rows.findIndex((r) => r.id === cur) : -1
    idx = idx === -1 ? (delta === 1 ? 0 : rows.length - 1) : idx + delta
    if (idx < 0 || idx >= rows.length) return // stop at the ends
    const row = rows[idx]!
    setCursor(row.id)
    expandGroup(row.rootId) // auto-expand as the cursor enters
  }

  // Keep the cursor row on screen.
  createEffect(() => {
    const id = cursor()
    if (!id) return
    queueMicrotask(() => {
      document
        .querySelector(`.inbox-row[data-facet-id="${id}"]`)
        ?.scrollIntoView({ block: 'nearest' })
    })
  })

  const isFormTarget = (t: EventTarget | null): boolean => {
    if (!(t instanceof HTMLElement)) return false
    return (
      t instanceof HTMLInputElement ||
      t instanceof HTMLTextAreaElement ||
      t instanceof HTMLSelectElement ||
      t.isContentEditable
    )
  }

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    if (isFormTarget(e.target)) return
    switch (e.key) {
      case 'j':
        e.preventDefault()
        moveCursor(1)
        break
      case 'k':
        e.preventDefault()
        moveCursor(-1)
        break
      case 'Enter': {
        const id = cursor()
        if (id) {
          e.preventDefault()
          store.setSelected(id)
        }
        break
      }
      case 'a': {
        const id = cursor()
        if (id) {
          e.preventDefault()
          void inbox.approve(id)
        }
        break
      }
      case 'Escape':
        if (store.selected()) {
          e.preventDefault()
          store.setSelected(null)
        }
        break
    }
  }

  onMount(() => {
    window.addEventListener('keydown', onKeyDown)
    onCleanup(() => window.removeEventListener('keydown', onKeyDown))
  })

  /** Open a row in Browse: scoped to its parent context, row selected. */
  const openRowInBrowse = (item: PendingItem): void => {
    store.goBrowse(item.parentId, item.id)
  }

  const writeHint = (): string | undefined => inbox.writeDenied() ?? undefined

  /** The selected pending item (if the selection is part of the queue) —
   *  powers the detail panel's approve action. */
  const selectedItem = createMemo<PendingItem | null>(() => {
    const id = store.selected()
    if (!id) return null
    return inbox.items().find((it) => it.id === id) ?? null
  })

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
        <button
          type="button"
          class="inbox-open-browse"
          title="open this epic in Browse"
          onClick={() => store.goBrowse(g.rootId)}
        >
          open in Browse →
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
        class={`inbox-row ${state().kind === 'approved' ? 'is-approved' : ''} ${
          cursor() === item.id ? 'is-cursor' : ''
        } ${store.selected() === item.id ? 'is-selected' : ''}`}
        data-facet-id={item.id}
      >
        <div
          class="inbox-row-main"
          onClick={() => {
            setCursor(item.id)
            store.setSelected(item.id)
          }}
        >
          <span class="inbox-row-title">{item.title}</span>
          <span class="inbox-row-id">{shortId(item.id)}</span>
          <Show when={item.priority}>
            <span class={`chip chip-priority chip-priority-${item.priority}`}>
              {item.priority}
            </span>
          </Show>
          <For each={item.tags}>{(t) => <span class="chip chip-tag">{t}</span>}</For>
          <span class="inbox-row-date">{shortDate(item.createdAt)}</span>
          <button
            type="button"
            class="inbox-open-browse"
            title="open in Browse"
            onClick={(ev) => {
              ev.stopPropagation()
              openRowInBrowse(item)
            }}
          >
            browse →
          </button>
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
      </div>
    )
  }

  return (
    <div class="scope-view inbox-page">
      <main class="scope-main">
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
                <Show
                  when={inbox.items().length === 0 || inbox.pendingCount() === 0}
                  fallback={<p>no pending facets match the current filter</p>}
                >
                  <p class="inbox-all-clear">all clear — nothing pending</p>
                  <button
                    type="button"
                    class="inbox-goto-browse"
                    onClick={() => store.goBrowse()}
                  >
                    browse the workspace →
                  </button>
                </Show>
              </div>
            </Show>
          </div>

          <footer class="kbd-hints">
            <kbd>j</kbd>/<kbd>k</kbd> move · <kbd>enter</kbd> open · <kbd>a</kbd>{' '}
            approve · <kbd>esc</kbd> close
          </footer>
        </div>
      </main>

      <Show when={store.selected()}>
        {(id) => (
          <DetailPanel
            facetId={id()}
            conn={props.conn}
            tab={store.detailTab()}
            onTabChange={store.setDetailTab}
            resolveChain={store.resolveChain}
            onClose={() => store.setSelected(null)}
            onNavigate={store.setSelected}
            onScopeTo={(fid) => store.goBrowse(fid)}
            actions={
              <Show when={selectedItem()}>
                {(item) => (
                  <>
                    <Show
                      when={inbox.rowState(item().id).kind !== 'approved'}
                      fallback={<span class="badge badge-ready">ready</span>}
                    >
                      <button
                        type="button"
                        class="inbox-approve"
                        disabled={!!inbox.writeDenied()}
                        title={writeHint() ?? 'set status to ready'}
                        onClick={() => void inbox.approve(item().id)}
                      >
                        ✓ approve
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="inbox-open-browse"
                      onClick={() => openRowInBrowse(item())}
                    >
                      open in Browse →
                    </button>
                  </>
                )}
              </Show>
            }
          />
        )}
      </Show>
    </div>
  )
}
