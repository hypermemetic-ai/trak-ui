// Discuss-backed notes thread for one facet — extracted from DagPanel so
// the Dossier document (TE-8) includes the SAME thread below the body.
// Class names are unchanged from the panel original (.dag-notes,
// .dag-note-compose, …) so existing styles and test selectors keep working.
//
// Auth posture (defect ae351b42-586a-40d9-b83f-d52a787b7234): posting is a
// self-retrying attempt — an auth-required failure parks the WHOLE gesture
// (post + clear draft + reload list) on the shared session queue and replays
// after re-login; the draft stays in the textarea until the note actually
// posts.

import { createSignal, createEffect, For, Show, untrack } from 'solid-js'
import type { WorkloadStore } from '@core/workload-store'
import type { TrakConnection } from '@core/connection'
import type { Comment, TrakEvent } from '../lib/trak/refs/types'
import { MarkdownBody } from './MarkdownBody'

export function NotesThread(props: {
  store: WorkloadStore
  conn: TrakConnection
  facetId: () => string | null
}) {
  const [notes, setNotes] = createSignal<Comment[] | null>(null)
  const [notesError, setNotesError] = createSignal<string | null>(null)
  const [draft, setDraft] = createSignal('')
  const [posting, setPosting] = createSignal(false)

  const loadNotes = async (sel: string): Promise<void> => {
    try {
      for await (const ev of props.conn.discuss.list(sel, null, null) as AsyncGenerator<TrakEvent>) {
        if (ev.type === 'comment_list') {
          setNotes(ev.comments)
          return
        }
      }
      setNotes([])
    } catch (err) {
      // Reads are anonymous-tolerant; intercept is a backstop so the raw
      // auth string can never land inline.
      if (props.store.session.intercept(err)) return
      setNotesError(err instanceof Error ? err.message : String(err))
    }
  }

  createEffect(() => {
    const sel = props.facetId()
    setNotes(null)
    setNotesError(null)
    setDraft('')
    if (sel) void loadNotes(sel)
  })

  const submitNote = async (): Promise<void> => {
    const sel = props.facetId()
    const body = draft().trim()
    if (!sel || !body) return
    const attempt = async (): Promise<void> => {
      try {
        await props.store.addNote(sel, body)
        setNotesError(null)
        if (untrack(() => props.facetId()) === sel) {
          setDraft('')
          await loadNotes(sel)
        }
      } catch (err) {
        if (props.store.session.intercept(err, attempt)) return
        setNotesError(err instanceof Error ? err.message : String(err))
      }
    }
    setPosting(true)
    try {
      await attempt()
    } finally {
      setPosting(false)
    }
  }

  const fmtTime = (iso: string): string => {
    const d = new Date(iso)
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
  }

  return (
    <section class="dag-notes">
      <h3>notes</h3>
      <Show when={notesError()}>
        <p class="error">{notesError()}</p>
      </Show>
      <Show when={notes()} fallback={<p class="meta">loading notes…</p>}>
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
          disabled={posting()}
        />
        <button
          type="button"
          onClick={() => void submitNote()}
          disabled={posting() || draft().trim().length === 0}
        >
          {posting() ? 'adding…' : 'add note'}
        </button>
      </div>
    </section>
  )
}
