// TE-24: the "raw" facet lens — a non-modal side drawer that slides in from
// the right of the dossier and shows a facet's RAW body markdown source plus
// its meta prettified, with a copy button. Additive: the rendered Document
// view stays mounted and unaffected; this is a second, closeable view of the
// same facet. Pure formatting lives in core/raw-facet.ts (bun-tested); this
// file is just the SolidJS shell + clipboard side effect.

import { createSignal, For, Show } from 'solid-js'
import type { DagNode } from '@core/dag'
import { rawMetaEntries, rawCopyPayload } from '@core/raw-facet'

export function RawFacetDrawer(props: {
  facet: DagNode
  onClose: () => void
}) {
  const [copied, setCopied] = createSignal(false)
  const entries = (): ReturnType<typeof rawMetaEntries> => rawMetaEntries(props.facet)

  const copy = async (): Promise<void> => {
    const text = rawCopyPayload(props.facet)
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1400)
    } catch {
      // Clipboard denied (insecure context / permissions) — surface nothing
      // loud; the source is on screen to copy by hand.
    }
  }

  return (
    <aside class="raw-drawer" data-raw-drawer aria-label="raw facet source">
      <div class="raw-drawer-head">
        <span class="raw-drawer-title">raw</span>
        <span class="raw-drawer-hint">source + meta</span>
        <button
          type="button"
          class="raw-drawer-copy"
          title="copy the raw body + meta"
          onClick={() => void copy()}
        >
          {copied() ? '✓ copied' : '⧉ copy'}
        </button>
        <button
          type="button"
          class="raw-drawer-close"
          aria-label="close raw view"
          title="close"
          onClick={() => props.onClose()}
        >
          ⟩
        </button>
      </div>
      <div class="raw-drawer-body">
        <section class="raw-sec">
          <div class="raw-sec-head">body</div>
          <Show
            when={props.facet.body && props.facet.body.trim().length > 0}
            fallback={<p class="raw-empty">(no body)</p>}
          >
            <pre class="raw-source">
              <code>{props.facet.body}</code>
            </pre>
          </Show>
        </section>
        <section class="raw-sec">
          <div class="raw-sec-head">meta</div>
          <dl class="raw-meta">
            <For each={entries()}>
              {(e) => (
                <div class={`raw-meta-row ${e.pretty ? 'pretty' : ''}`} data-meta-key={e.key}>
                  <dt class="raw-meta-key">{e.key}</dt>
                  <dd class="raw-meta-val">
                    <Show
                      when={e.pretty}
                      fallback={<span class="raw-meta-scalar">{e.value}</span>}
                    >
                      <pre class="raw-meta-json">
                        <code>{e.value}</code>
                      </pre>
                    </Show>
                  </dd>
                </div>
              )}
            </For>
          </dl>
        </section>
      </div>
    </aside>
  )
}
