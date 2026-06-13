import { createEffect } from 'solid-js'
import { renderMarkdown, renderMermaidIn, renderHtmlFramesIn } from '@core/markdown'
import { highlightCodeIn } from '@core/highlight'

export interface MarkdownBodyProps {
  source: string
  /** Invoked when the user clicks an auto-linked facet UUID in the body. */
  onNavigate?: (facetId: string) => void
}

/**
 * Renders a facet body as Linear-style markdown. The HTML comes from
 * markdown-it with `html: false` (raw HTML in bodies is escaped, never
 * injected); ```mermaid fences are upgraded to inline SVG after mount,
 * falling back to a plain code block per-diagram on parse error. Fences in
 * a known language are syntax-highlighted after mount by a lazy-loaded
 * highlight.js pass (TE-13); unknown/untagged fences stay plain.
 */
export function MarkdownBody(props: MarkdownBodyProps) {
  let ref: HTMLDivElement | undefined

  createEffect(() => {
    const html = renderMarkdown(props.source)
    if (!ref) return
    ref.innerHTML = html
    void renderMermaidIn(ref)
    renderHtmlFramesIn(ref) // TRAK-FRAMES: sandboxed html-frame blocks → iframes
    void highlightCodeIn(ref)
  })

  // Delegated click handler for UUID facet links — we have no router, so
  // bare UUIDs become <a class="facet-link" data-facet-id> spans that we
  // intercept here and forward to the scope store.
  const handleClick = (ev: MouseEvent) => {
    const target = ev.target as HTMLElement
    const link = target.closest<HTMLElement>('a.facet-link')
    if (!link) return
    ev.preventDefault()
    const id = link.dataset.facetId
    if (id) props.onNavigate?.(id)
  }

  return <div class="markdown-body" ref={ref} onClick={handleClick} />
}
