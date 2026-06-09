import { createSignal, createEffect, For, Show, onCleanup, type JSX } from 'solid-js'
import type { TrakConnection } from '@core/connection'
import type { AncestryNode } from '@core/ancestry'
import type { Facet, TrakEvent } from '../lib/trak/refs/types'
import { MarkdownBody } from './MarkdownBody'
import { DepsFlow } from './DepsFlow'

type DetailTab = 'body' | 'children' | 'deps'

interface ChildSummary {
  id: string
  title: string
  status: string
  childCount: number
}

export interface DetailPanelProps {
  facetId: string
  conn: TrakConnection
  /** Cached parent-chain walk (root-first, includes the facet) — from the
   *  scope store, so crumbs never refetch what the app already knows. */
  resolveChain: (id: string) => Promise<AncestryNode[]>
  onClose: () => void
  /** Select another facet in the panel (parent link, children, body links). */
  onNavigate: (facetId: string) => void
  /** Re-scope Browse to a facet (null = workspace). The crumb and the
   *  "scope here" affordance both land here; from the inbox this switches
   *  destination to Browse. */
  onScopeTo: (facetId: string | null, title: string) => void
  /** Extra footer actions (e.g. the inbox's approve / open-in-Browse). */
  actions?: JSX.Element
}

export function DetailPanel(props: DetailPanelProps) {
  const [detail, setDetail] = createSignal<Facet | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [chain, setChain] = createSignal<AncestryNode[]>([])
  const [tab, setTab] = createSignal<DetailTab>('body')
  const [children, setChildren] = createSignal<ChildSummary[] | null>(null)

  createEffect(() => {
    const id = props.facetId
    setDetail(null)
    setError(null)
    setChain([])
    setChildren(null)
    setTab('body')
    let cancelled = false

    void (async () => {
      try {
        for await (const ev of props.conn.facet.get(id) as AsyncGenerator<TrakEvent>) {
          if (cancelled) return
          if (ev.type === 'facet_detail') {
            setDetail(ev.facet)
            break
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

    // Ancestry crumb — cached walk, so this is usually free.
    void props.resolveChain(id).then((c) => {
      if (!cancelled) setChain(c)
    })

    onCleanup(() => {
      cancelled = true
    })
  })

  // Children list — fetched lazily when the tab is first opened.
  createEffect(() => {
    if (tab() !== 'children' || children() !== null) return
    const id = props.facetId
    let cancelled = false
    void (async () => {
      const kids: ChildSummary[] = []
      try {
        for await (const ev of props.conn.facet.list(id) as AsyncGenerator<TrakEvent>) {
          if (cancelled) return
          if (ev.type === 'facet_summary') {
            kids.push({
              id: ev.id,
              title: ev.title,
              status: ev.status,
              childCount: ev.childCount,
            })
          }
        }
      } catch {
        // Partial list is fine.
      }
      if (!cancelled) setChildren(kids)
    })()
    onCleanup(() => {
      cancelled = true
    })
  })

  const parentTitle = (): string | null => {
    const c = chain()
    if (c.length < 2) return null
    return c[c.length - 2]!.title
  }

  const truncate = (s: string, max: number): string =>
    s.length > max ? s.slice(0, max - 1) + '…' : s

  return (
    <aside class="detail-panel">
      <button type="button" class="detail-close" onClick={props.onClose} aria-label="close">
        ×
      </button>

      {/* Ancestry crumb: workspace / root / … / self. Every segment except
          the facet itself re-scopes Browse there. */}
      <nav class="detail-crumb">
        <button
          type="button"
          class="crumb"
          onClick={() => props.onScopeTo(null, 'workspace')}
        >
          workspace
        </button>
        <For each={chain()}>
          {(n, idx) => (
            <>
              <span class="sep">/</span>
              <button
                type="button"
                class="crumb"
                disabled={idx() === chain().length - 1}
                onClick={() => props.onScopeTo(n.id, n.title)}
              >
                {truncate(n.title, 24)}
              </button>
            </>
          )}
        </For>
      </nav>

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
            <div class="detail-meta-row">
              <span class={`badge badge-${d().status}`}>{d().status}</span>
              <span class="meta">owner: {d().owner}</span>
              <button
                type="button"
                class="detail-scope-here"
                title="re-scope Browse to this facet"
                onClick={() => props.onScopeTo(d().id, d().title)}
              >
                ↳ scope here
              </button>
            </div>
            <Show when={d().parentId}>
              {(pid) => (
                <p class="meta">
                  parent:{' '}
                  <button
                    type="button"
                    class="detail-parent-link"
                    onClick={() => props.onNavigate(pid())}
                  >
                    {parentTitle() ?? pid()}
                  </button>
                </p>
              )}
            </Show>

            <div class="detail-tabs" role="tablist">
              <button
                type="button"
                class={`detail-tab ${tab() === 'body' ? 'active' : ''}`}
                onClick={() => setTab('body')}
              >
                body
              </button>
              <button
                type="button"
                class={`detail-tab ${tab() === 'children' ? 'active' : ''}`}
                onClick={() => setTab('children')}
              >
                children
              </button>
              <button
                type="button"
                class={`detail-tab ${tab() === 'deps' ? 'active' : ''}`}
                onClick={() => setTab('deps')}
              >
                deps
              </button>
            </div>

            <Show when={tab() === 'body'}>
              <Show when={d().body} fallback={<p class="meta">(no body)</p>}>
                {(body) => (
                  <MarkdownBody source={body()} onNavigate={props.onNavigate} />
                )}
              </Show>
            </Show>

            <Show when={tab() === 'children'}>
              <Show when={children()} fallback={<p class="meta">loading children…</p>}>
                {(kids) => (
                  <Show
                    when={kids().length > 0}
                    fallback={<p class="meta">(no children)</p>}
                  >
                    <ul class="detail-children">
                      <For each={kids()}>
                        {(k) => (
                          <li>
                            <span class={`badge badge-${k.status}`}>{k.status}</span>
                            <button
                              type="button"
                              class="detail-child-link"
                              onClick={() => props.onNavigate(k.id)}
                            >
                              {k.title}
                            </button>
                            <Show when={k.childCount > 0}>
                              <span class="tree-count">{k.childCount}</span>
                            </Show>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                )}
              </Show>
            </Show>

            <Show when={tab() === 'deps'}>
              <DepsFlow
                conn={props.conn}
                focalId={d().id}
                onNavigate={props.onNavigate}
              />
            </Show>

            <Show when={props.actions}>
              <div class="detail-actions">{props.actions}</div>
            </Show>
          </>
        )}
      </Show>
    </aside>
  )
}
