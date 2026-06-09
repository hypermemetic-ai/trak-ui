import { createSignal, createEffect, Show, onCleanup } from 'solid-js'
import type { TrakConnection } from '@core/connection'
import type { Facet, TrakEvent } from '../lib/trak/refs/types'
import { MarkdownBody } from './MarkdownBody'

export interface DetailPanelProps {
  facetId: string
  conn: TrakConnection
  onClose: () => void
  /** Navigate to another facet (UUID links inside the body). */
  onNavigate?: (facetId: string) => void
}

export function DetailPanel(props: DetailPanelProps) {
  const [detail, setDetail] = createSignal<Facet | null>(null)
  const [error, setError] = createSignal<string | null>(null)

  createEffect(() => {
    const id = props.facetId
    setDetail(null)
    setError(null)
    let cancelled = false

    void (async () => {
      try {
        for await (const ev of props.conn.facet.get(id) as AsyncGenerator<TrakEvent>) {
          if (cancelled) return
          if (ev.type === 'facet_detail') {
            setDetail(ev.facet)
            return
          }
          if (ev.type === 'error') {
            setError(ev.message)
            return
          }
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err))
        }
      }
    })()

    onCleanup(() => {
      cancelled = true
    })
  })

  return (
    <aside class="detail-panel">
      <button type="button" onClick={props.onClose} aria-label="close">
        ×
      </button>
      <Show
        when={detail()}
        fallback={
          <Show when={error()} fallback={<div class="meta">loading…</div>}>
            <div class="error">{error()}</div>
          </Show>
        }
      >
        {(d) => (
          <>
            <h2>{d().title}</h2>
            <span class={`badge badge-${d().status}`}>{d().status}</span>
            <p class="meta">owner: {d().owner}</p>
            <Show when={d().parentId}>
              <p class="meta">parent: {d().parentId}</p>
            </Show>
            <Show when={d().body} fallback={<p class="meta">(no body)</p>}>
              {(body) => (
                <MarkdownBody source={body()} onNavigate={props.onNavigate} />
              )}
            </Show>
          </>
        )}
      </Show>
    </aside>
  )
}
