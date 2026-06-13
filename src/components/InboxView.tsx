// Inbox — the approval queue destination (every status=pending facet,
// grouped one level below the Workload root), resurrected from the
// approval-inbox epic and re-skinned for the DAG-era app:
//
//   * groups are collapsible (collapsed by default — 27 groups / ~456 rows
//     stay scannable), with per-group approve-all + count confirm;
//   * rows approve individually (optimistic, writeDenied hint, retry);
//   * clicking a row expands its body inline (MarkdownBody);
//   * "open in DAG →" lands on / with ?sel=<id> — the DAG's ancestor
//     auto-reveal expands the containment chain so the node is visible;
//   * keyboard: j/k move the cursor, enter toggles the body, a approves,
//     esc collapses the open body.
//
// All write semantics live in InboxStore (core/inbox-store.ts), which routes
// auth-required failures through the shared session interceptor.

import { For, Show, createSignal, createMemo, createEffect, onMount, onCleanup } from 'solid-js'
import type { InboxStore } from '@core/inbox-store'
import type { WorkloadStore } from '@core/workload-store'
import type { TrakConnection } from '@core/connection'
import type { PendingItem, InboxGroup } from '@core/inbox'
import type { Comment } from '../lib/trak/refs/types'
import { shortId, shortDate, isUrgentPriority } from '@core/inbox'
import { dagLens } from '@core/lens'
import { requestSectionJump } from '@core/section-jump'
import { LensBar } from './LensBar'
import { MarkdownBody } from './MarkdownBody'
import { createDiscussThread } from './NotesThread'

export interface InboxViewProps {
  inbox: InboxStore
  store: WorkloadStore
  conn: TrakConnection
}

export function InboxView(props: InboxViewProps) {
  const inbox = props.inbox
  const store = props.store

  // Collapsed-by-default groups keep the queue scannable.
  const [expanded, setExpanded] = createSignal<Set<string>>(new Set())
  // Group id with an armed (awaiting confirm) approve-all button.
  const [confirming, setConfirming] = createSignal<string | null>(null)
  // Row whose body is expanded inline.
  const [openBody, setOpenBody] = createSignal<string | null>(null)
  // Row whose comment thread/composer is expanded inline (TE-19).
  const [openComments, setOpenComments] = createSignal<string | null>(null)
  // Keyboard row cursor (facet id).
  const [cursor, setCursor] = createSignal<string | null>(null)

  /** Open the composer on a row and put the caret in it (the `c` key and
   *  the 💬 affordance share this). */
  const openComposer = (id: string): void => {
    setOpenComments(id)
    queueMicrotask(() => {
      document
        .querySelector<HTMLTextAreaElement>(
          `.inbox-row[data-facet-id="${id}"] .inbox-comment-compose textarea`,
        )
        ?.focus()
    })
  }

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

  // ── TE-16 lenses on the queue ─────────────────────────────────────────
  // The inbox is pending-only by construction, so only the
  // dependency-state lenses mean anything here: Ready (depends_on targets
  // all terminal — approvable with confidence), Blocked, Urgent. Active /
  // Done rows can't exist in a pending queue, so those chips are not
  // offered on this surface. Same shared session-persistent lens as the
  // DAG surfaces; blocked semantics ride on the workload store (TE-6).
  const INBOX_LENSES = ['ready', 'blocked', 'urgent'] as const
  const rowPassesLens = (it: PendingItem): boolean => {
    switch (dagLens()) {
      case 'ready':
        return !store.blocked().has(it.id)
      case 'blocked':
        return store.blocked().has(it.id)
      case 'urgent':
        return isUrgentPriority(it.priority)
      default:
        // 'all' — and the DAG-only lenses (active/done) don't constrain a
        // queue that can't contain them.
        return true
    }
  }
  const shownUrgent = createMemo<PendingItem[]>(() =>
    inbox.urgentItems().filter(rowPassesLens),
  )
  const shownGroups = createMemo<InboxGroup[]>(() =>
    inbox
      .groups()
      .map((g) => ({ ...g, items: g.items.filter(rowPassesLens) }))
      .filter((g) => g.items.length > 0),
  )

  /** The group key a row renders under (epic-level regrouping means it is
   *  NOT always item.rootId — find it in the live groups). */
  const groupOf = (id: string): string | null => {
    for (const g of shownGroups()) {
      if (g.items.some((it) => it.id === id)) return g.rootId
    }
    return null
  }

  const totalShown = createMemo(
    () =>
      shownUrgent().length +
      shownGroups().reduce((n, g) => n + g.items.length, 0),
  )

  /** All rows in display order — the cursor's traversal space. The pinned
   *  URGENT section renders first, so its rows lead the traversal. */
  const allRows = createMemo<PendingItem[]>(() => [
    ...shownUrgent(),
    ...shownGroups().flatMap((g) => g.items),
  ])

  const moveCursor = (delta: 1 | -1): void => {
    const rows = allRows()
    if (rows.length === 0) return
    const cur = cursor()
    let idx = cur ? rows.findIndex((r) => r.id === cur) : -1
    idx = idx === -1 ? (delta === 1 ? 0 : rows.length - 1) : idx + delta
    if (idx < 0 || idx >= rows.length) return // stop at the ends
    const row = rows[idx]!
    setCursor(row.id)
    const g = groupOf(row.id)
    if (g) expandGroup(g) // auto-expand as the cursor enters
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
          setOpenBody(openBody() === id ? null : id)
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
      case 'u': {
        const id = cursor()
        if (id) {
          e.preventDefault()
          const it = allRows().find((r) => r.id === id)
          if (it) void inbox.setUrgent(id, !isUrgentPriority(it.priority))
        }
        break
      }
      case 'c': {
        // TE-19: open the comment composer on the cursor row.
        const id = cursor()
        if (id) {
          e.preventDefault()
          openComposer(id)
        }
        break
      }
      case 'Escape':
        if (openComments()) {
          e.preventDefault()
          setOpenComments(null)
        } else if (openBody()) {
          e.preventDefault()
          setOpenBody(null)
        }
        break
    }
  }

  // The view only mounts while the inbox destination is showing, so the
  // listener never fights the DAG's keyboard surface.
  onMount(() => {
    window.addEventListener('keydown', onKeyDown)
    onCleanup(() => window.removeEventListener('keydown', onKeyDown))
  })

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
        <button
          type="button"
          class="inbox-open-dag"
          title="open this group in the DAG"
          onClick={() => store.openInDag(g.rootId)}
        >
          open in DAG →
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

  /** TE-19: per-row discuss thread — the SAME machinery the dossier Notes
   *  section runs (createDiscussThread → store.addNote → discuss.comment),
   *  not a fork. Mounted only while the row's comments are expanded, so
   *  the thread loads on open. Preview = the latest few + count; the full
   *  thread is one click away in the dossier's Notes section. */
  const RowComments = (item: PendingItem) => {
    const thread = createDiscussThread(store, props.conn, () => item.id)
    const [draft, setDraft] = createSignal('')
    const PREVIEW = 3
    const preview = (): Comment[] => (thread.notes() ?? []).slice(-PREVIEW)

    const submit = (): void => {
      void thread.post(draft(), () => setDraft(''))
    }

    const openThreadInDossier = (): void => {
      requestSectionJump('dossier-sec-notes')
      store.openDossier(item.id)
    }

    const fmtTime = (iso: string): string => {
      const d = new Date(iso)
      return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
    }

    return (
      <div class="inbox-row-comments" data-comments-for={item.id}>
        <div class="inbox-comments-head">
          <span class="inbox-comments-count">
            {thread.notes() === null
              ? 'loading comments…'
              : `${thread.count()} comment${thread.count() === 1 ? '' : 's'}`}
          </span>
          <Show when={thread.count() > PREVIEW}>
            <span class="inbox-comments-more">showing latest {PREVIEW}</span>
          </Show>
          <button
            type="button"
            class="inbox-comments-dossier"
            title="open the dossier at its Notes section"
            onClick={openThreadInDossier}
          >
            full thread in dossier →
          </button>
        </div>
        <Show when={preview().length > 0}>
          <ul class="dag-note-list">
            <For each={preview()}>
              {(c) => (
                <li class="dag-note">
                  <div class="dag-note-head">
                    <span class="dag-note-author">{c.authorName ?? c.author}</span>
                    <span class="dag-note-time">{fmtTime(c.createdAt)}</span>
                  </div>
                  <MarkdownBody source={c.body} />
                </li>
              )}
            </For>
          </ul>
        </Show>
        {/* Failures surface like every other inbox write: an error band
            with retry, plus the writeDenied hint disabling the post. */}
        <Show when={thread.error()}>
          <div class="inbox-row-error">
            {thread.error()}
            <button
              type="button"
              class="inbox-retry"
              disabled={!!inbox.writeDenied()}
              title={writeHint()}
              onClick={submit}
            >
              retry
            </button>
          </div>
        </Show>
        <div class="inbox-comment-compose">
          <textarea
            placeholder="comment on this facet (markdown ok)…"
            value={draft()}
            onInput={(e) => setDraft(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setOpenComments(null)
              } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                submit()
              }
            }}
            disabled={thread.posting()}
          />
          <button
            type="button"
            class="inbox-comment-post"
            disabled={
              thread.posting() || draft().trim().length === 0 || !!inbox.writeDenied()
            }
            title={writeHint() ?? 'post to this facet’s discuss thread (⌘↵)'}
            onClick={submit}
          >
            {thread.posting() ? 'posting…' : 'post comment'}
          </button>
        </div>
      </div>
    )
  }

  const Row = (item: PendingItem) => {
    const state = () => inbox.rowState(item.id)
    const urgent = isUrgentPriority(item.priority)
    return (
      <div
        class={`inbox-row ${state().kind === 'approved' ? 'is-approved' : ''} ${
          urgent ? 'is-urgent' : ''
        } ${cursor() === item.id ? 'is-cursor' : ''} ${
          openBody() === item.id ? 'is-open' : ''
        }`}
        data-facet-id={item.id}
      >
        <div
          class="inbox-row-main"
          onClick={() => {
            setCursor(item.id)
            setOpenBody(openBody() === item.id ? null : item.id)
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
            class="inbox-open-dag"
            title="open in the DAG (selected + revealed)"
            onClick={(ev) => {
              ev.stopPropagation()
              store.openInDag(item.id)
            }}
          >
            open in DAG →
          </button>
          {/* TE-19: reply from the row — toggles the inline thread +
              composer below (same discuss write path as the dossier). */}
          <button
            type="button"
            class={`inbox-comment-toggle ${openComments() === item.id ? 'on' : ''}`}
            title={
              openComments() === item.id
                ? 'close the comment thread'
                : 'comment on this facet (c)'
            }
            onClick={(ev) => {
              ev.stopPropagation()
              if (openComments() === item.id) {
                setOpenComments(null)
              } else {
                setCursor(item.id)
                openComposer(item.id)
              }
            }}
          >
            💬 comment
          </button>
          {/* Urgent promote/clear toggle (TE-5). Marking pins the row into
              the URGENT section at the top; clearing returns it to its
              group. The click is the authorization. */}
          <button
            type="button"
            class={`inbox-urgent-toggle ${urgent ? 'on' : ''}`}
            disabled={!!inbox.writeDenied() || inbox.urgentState(item.id).kind === 'saving'}
            title={
              writeHint() ??
              (urgent
                ? 'clear urgent — return this row to its group'
                : 'mark urgent — pin this row to the top of the inbox')
            }
            onClick={(ev) => {
              ev.stopPropagation()
              void inbox.setUrgent(item.id, !urgent)
            }}
          >
            {inbox.urgentState(item.id).kind === 'saving'
              ? '⚑ saving…'
              : urgent
                ? '⚑ clear'
                : '⚑ urgent'}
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
              {state().kind === 'approving' ? 'approving…' : '✓ approve'}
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
        <Show when={inbox.urgentState(item.id).kind === 'error'}>
          <div class="inbox-row-error">
            {(inbox.urgentState(item.id) as { kind: 'error'; message: string }).message}
            <button
              type="button"
              class="inbox-retry"
              disabled={!!inbox.writeDenied()}
              title={writeHint()}
              onClick={() => void inbox.setUrgent(item.id, !urgent)}
            >
              retry
            </button>
          </div>
        </Show>
        <Show when={openBody() === item.id}>
          <div class="inbox-row-body">
            <Show when={item.body} fallback={<p class="meta">(no body)</p>}>
              {(body) => (
                <MarkdownBody source={body()} onNavigate={(fid) => store.openInDag(fid)} />
              )}
            </Show>
          </div>
        </Show>
        <Show when={openComments() === item.id}>{RowComments(item)}</Show>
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
        {/* TE-16: dependency-state lenses over the queue (shared,
            session-persistent — the DAG surfaces follow along). */}
        <LensBar lenses={INBOX_LENSES} />
        <span class="inbox-total">
          {inbox.pendingCount()} pending
          <Show when={totalShown() !== inbox.items().length}> · {totalShown()} shown</Show>
        </span>
      </div>

      <Show when={inbox.writeDenied()}>
        <div class="inbox-banner error">approvals disabled — {inbox.writeDenied()}</div>
      </Show>
      <Show when={inbox.loadError()}>
        <div class="inbox-banner error">{inbox.loadError()}</div>
      </Show>
      <Show when={inbox.loading()}>
        <div class="inbox-banner">loading pending facets…</div>
      </Show>

      <div class="inbox-groups">
        {/* Pinned URGENT section (TE-5): every urgent row, across all
            groups, always expanded, at the very top. */}
        <Show when={shownUrgent().length > 0}>
          <section class="inbox-group inbox-urgent-section">
            <header class="inbox-group-header inbox-urgent-header">
              <span class="inbox-urgent-marker" aria-hidden="true">
                ⚑
              </span>
              <span class="inbox-group-title">URGENT</span>
              <span class="inbox-group-count">{shownUrgent().length}</span>
            </header>
            <div class="inbox-rows">
              <For each={shownUrgent()}>{(item) => Row(item)}</For>
            </div>
          </section>
        </Show>
        <For each={shownGroups()}>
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
        <Show
          when={
            !inbox.loading() &&
            shownGroups().length === 0 &&
            shownUrgent().length === 0
          }
        >
          <div class="inbox-empty">
            <Show
              when={inbox.items().length === 0 || inbox.pendingCount() === 0}
              fallback={<p>no pending facets match the current filter</p>}
            >
              <p class="inbox-all-clear">all clear — nothing pending</p>
              <button
                type="button"
                class="inbox-goto-dag"
                onClick={() => store.openDossier(null)}
              >
                back to the Workload →
              </button>
            </Show>
          </div>
        </Show>
      </div>

      <footer class="kbd-hints">
        <kbd>j</kbd>/<kbd>k</kbd> move · <kbd>enter</kbd> body · <kbd>a</kbd> approve ·{' '}
        <kbd>u</kbd> urgent · <kbd>c</kbd> comment · <kbd>⌘↵</kbd> post ·{' '}
        <kbd>esc</kbd> close
      </footer>
    </div>
  )
}
