// Discuss-backed notes thread for one facet — extracted from DagPanel so
// the Dossier document (TE-8) includes the SAME thread below the body.
// Class names are unchanged from the panel original (.dag-notes,
// .dag-note-compose, …) so existing styles and test selectors keep working.
//
// TE-19: the load/post machinery lives in createDiscussThread so the inbox
// row composer reuses the IDENTICAL write path (store.addNote →
// discuss.comment) instead of forking it. Posting is optimistic: the
// comment appears immediately and is replaced by server truth on success,
// reverted on hard failure.
//
// Auth posture (defect ae351b42-586a-40d9-b83f-d52a787b7234): posting is a
// self-retrying attempt — an auth-required failure parks the WHOLE gesture
// (post + onPosted + reload list) on the shared session queue and replays
// after re-login; the optimistic comment stays visible (the gesture WILL
// land) and the draft stays in the textarea until the note actually posts.

import { createSignal, createEffect, For, Show, untrack, type Accessor } from 'solid-js'
import type { WorkloadStore } from '@core/workload-store'
import type { TrakConnection } from '@core/connection'
import type { Comment, TrakEvent } from '../lib/trak/refs/types'
import { MarkdownBody } from './MarkdownBody'

export interface DiscussThreadModel {
  /** Server thread (oldest first) + any in-flight optimistic appends;
   *  null while the first load is in flight. */
  notes: Accessor<Comment[] | null>
  count: Accessor<number>
  error: Accessor<string | null>
  posting: Accessor<boolean>
  /** Post a comment via the shared dossier write path (store.addNote).
   *  Optimistic append; revert + error on hard failure; parked on the
   *  session queue (optimism kept) when auth expired. Resolves true when
   *  the write landed; `onPosted` fires on the landing path — even a
   *  post-re-login replay — while the facet is still the current one. */
  post: (body: string, onPosted?: () => void) => Promise<boolean>
}

export function createDiscussThread(
  store: WorkloadStore,
  conn: TrakConnection,
  facetId: () => string | null,
): DiscussThreadModel {
  const [notes, setNotes] = createSignal<Comment[] | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [posting, setPosting] = createSignal(false)

  const loadNotes = async (sel: string): Promise<void> => {
    try {
      for await (const ev of conn.discuss.list(sel, null, null) as AsyncGenerator<TrakEvent>) {
        if (ev.type === 'comment_list') {
          setNotes(ev.comments)
          return
        }
      }
      setNotes([])
    } catch (err) {
      // Reads are anonymous-tolerant; intercept is a backstop so the raw
      // auth string can never land inline.
      if (store.session.intercept(err)) return
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  createEffect(() => {
    const sel = facetId()
    setNotes(null)
    setError(null)
    if (sel) void loadNotes(sel)
  })

  const post = async (body: string, onPosted?: () => void): Promise<boolean> => {
    const sel = facetId()
    const trimmed = body.trim()
    if (!sel || !trimmed) return false
    // Optimistic append (TE-19): visible immediately, replaced by server
    // truth on the reload, removed on hard failure.
    const provisional: Comment = {
      id: `optimistic-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      author: 'you',
      authorName: null,
      body: trimmed,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      edited: false,
      facetId: sel,
      parentCommentId: null,
    }
    setNotes((prev) => [...(prev ?? []), provisional])
    let landed = false
    const attempt = async (): Promise<void> => {
      try {
        await store.addNote(sel, trimmed)
        landed = true
        setError(null)
        if (untrack(() => facetId()) === sel) {
          onPosted?.()
          await loadNotes(sel)
        }
      } catch (err) {
        // Parked for replay after re-login — the optimistic comment stays.
        if (store.session.intercept(err, attempt)) return
        setNotes((prev) => (prev ? prev.filter((c) => c.id !== provisional.id) : prev))
        setError(err instanceof Error ? err.message : String(err))
      }
    }
    setPosting(true)
    try {
      await attempt()
    } finally {
      setPosting(false)
    }
    return landed
  }

  return {
    notes,
    count: () => notes()?.length ?? 0,
    error,
    posting,
    post,
  }
}

export function NotesThread(props: {
  store: WorkloadStore
  conn: TrakConnection
  facetId: () => string | null
}) {
  const thread = createDiscussThread(props.store, props.conn, props.facetId)
  const [draft, setDraft] = createSignal('')

  // Navigating to another facet abandons the draft (pre-TE-19 behavior).
  createEffect(() => {
    props.facetId()
    setDraft('')
  })

  const submitNote = (): void => {
    void thread.post(draft(), () => setDraft(''))
  }

  const fmtTime = (iso: string): string => {
    const d = new Date(iso)
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
  }

  return (
    <section class="dag-notes">
      <h3>notes</h3>
      <Show when={thread.error()}>
        <p class="error">{thread.error()}</p>
      </Show>
      <Show when={thread.notes()} fallback={<p class="meta">loading notes…</p>}>
        {(list) => (
          <Show when={list().length > 0} fallback={<p class="meta">(no notes yet)</p>}>
            <ul class="dag-note-list">
              <For each={list()}>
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
        )}
      </Show>
      <div class="dag-note-compose">
        <textarea
          placeholder="add a note (markdown ok)…"
          value={draft()}
          onInput={(e) => setDraft(e.currentTarget.value)}
          disabled={thread.posting()}
        />
        <button
          type="button"
          onClick={submitNote}
          disabled={thread.posting() || draft().trim().length === 0}
        >
          {thread.posting() ? 'adding…' : 'add note'}
        </button>
      </div>
    </section>
  )
}
