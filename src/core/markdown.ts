// Markdown + mermaid renderer.
//
// Pure, framework-free: hands back HTML strings plus a post-mount hook that
// asks mermaid to find ` ```mermaid ` blocks and replace them with inline SVG.
//
// Design notes:
//   * markdown-it is preferred over marked because we already have plugin
//     points we want (task-lists, future custom token rules for [[wiki]]).
//   * mermaid 11.x is dynamic-imported on first use — it's a ~2 MB dependency
//     and most facets have no diagrams, so the main bundle shouldn't pay for
//     it. Each block is rendered individually via `mermaid.render` so a parse
//     error in one diagram degrades that block to a plain code block instead
//     of blanking the pane or poisoning its siblings.
//   * UUID auto-linking is implemented as a markdown-it core rule that runs
//     after `linkify` and rewrites bare UUID text into clickable spans that
//     fire a custom router event. We don't use <a href> because we don't have
//     a router; the click handler is delegated on the detail container.

import MarkdownIt from 'markdown-it'
// markdown-it-task-lists has no @types shipping in v2; declare via require-shim.
// @ts-expect-error — no @types package upstream
import taskLists from 'markdown-it-task-lists'
import { resolveHighlightLanguage } from './highlight'

type Mermaid = typeof import('mermaid').default

// UUID v4-ish recogniser, case-insensitive. Loose enough for trak's ids.
const UUID_RE = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g

// Mermaid is loaded lazily (it's ~2 MB) and initialised once. Re-initialising
// every render leaks the global theme cache and causes flicker on first mount.
let mermaidPromise: Promise<Mermaid> | null = null
function ensureMermaid(): Promise<Mermaid> {
  if (mermaidPromise) return mermaidPromise
  mermaidPromise = import('mermaid').then(({ default: mermaid }) => {
    mermaid.initialize({
      startOnLoad: false,
      theme: 'dark',
      securityLevel: 'strict',
      fontFamily: 'inherit',
      themeVariables: {
        // Match the trak-ui palette so diagrams blend with the chrome.
        background: '#0d1117',
        primaryColor: '#21262d',
        primaryTextColor: '#c9d1d9',
        primaryBorderColor: '#30363d',
        lineColor: '#6e7681',
        secondaryColor: '#161b22',
        tertiaryColor: '#161b22',
      },
    })
    return mermaid
  })
  return mermaidPromise
}

// One singleton, configured for our needs. markdown-it instances are cheap to
// build but reusing one means we benefit from its internal regex caching.
let mdSingleton: MarkdownIt | null = null
function md(): MarkdownIt {
  if (mdSingleton) return mdSingleton
  const m = new MarkdownIt({
    html: false, // user-authored bodies shouldn't punch through to raw HTML
    linkify: true,
    breaks: false,
    typographer: false,
  })
  m.use(taskLists, { enabled: false, label: true })

  // Custom fence rule: mermaid blocks become a placeholder <pre> that the
  // mermaid runtime will replace in-place after mount; fences in a language
  // the highlighter knows (TE-13) get a `data-hl` tag that the lazy
  // highlight.js pass (src/core/highlight.ts) picks up after mount. The
  // data-hl value is the resolver's CANONICAL name — a closed set — never
  // the raw info string, so arbitrary fence tags can't smuggle attribute
  // content. Unknown/untagged fences fall through to the default renderer
  // and stay plain.
  const defaultFence =
    m.renderer.rules.fence ??
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options))
  m.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const token = tokens[idx]
    if (token && token.info.trim() === 'mermaid') {
      // Mermaid will inspect `.mermaid` nodes — render the raw source inside
      // a pre with that class. The text is HTML-escaped by mermaid itself.
      const code = token.content
      return `<pre class="mermaid">${escapeHtml(code)}</pre>`
    }
    const lang = token ? resolveHighlightLanguage(token.info) : null
    if (token && lang) {
      return `<pre><code class="language-${lang}" data-hl="${lang}">${escapeHtml(token.content)}</code></pre>`
    }
    return defaultFence(tokens, idx, options, env, self)
  }

  // After inline tokenisation, walk text tokens and turn bare UUIDs into
  // clickable spans. Done as a post-inline core rule so we don't have to
  // re-parse — we just split text tokens on UUID matches.
  m.core.ruler.after('inline', 'trak-uuid-link', (state) => {
    for (const blockToken of state.tokens) {
      if (blockToken.type !== 'inline' || !blockToken.children) continue
      const next: typeof blockToken.children = []
      for (const tok of blockToken.children) {
        if (tok.type !== 'text' || !UUID_RE.test(tok.content)) {
          next.push(tok)
          continue
        }
        UUID_RE.lastIndex = 0
        const content = tok.content
        let last = 0
        let match: RegExpExecArray | null
        while ((match = UUID_RE.exec(content))) {
          if (match.index > last) {
            const leading = new state.Token('text', '', 0)
            leading.content = content.slice(last, match.index)
            next.push(leading)
          }
          const link = new state.Token('html_inline', '', 0)
          link.content = `<a class="facet-link" data-facet-id="${match[0]}" href="#">${match[0]}</a>`
          next.push(link)
          last = UUID_RE.lastIndex
        }
        if (last < content.length) {
          const trailing = new state.Token('text', '', 0)
          trailing.content = content.slice(last)
          next.push(trailing)
        }
        UUID_RE.lastIndex = 0
      }
      blockToken.children = next
    }
  })

  mdSingleton = m
  return m
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Render markdown source to a HTML string. Synchronous. */
export function renderMarkdown(source: string): string {
  return md().render(source)
}

// Unique ids for mermaid.render — it requires one per invocation.
let mermaidSeq = 0

/**
 * Render every `.mermaid` block inside `container` to inline SVG. Safe to
 * call repeatedly; processed blocks are tagged with `data-processed` so
 * subsequent runs are no-ops. Each block renders independently: a parse
 * error degrades that one block to a plain code block with an error note —
 * a broken diagram never blanks the pane or poisons its siblings.
 */
export async function renderMermaidIn(container: HTMLElement): Promise<void> {
  const blocks = Array.from(
    container.querySelectorAll<HTMLElement>('pre.mermaid:not([data-processed])'),
  )
  if (blocks.length === 0) return
  const mermaid = await ensureMermaid()

  for (const block of blocks) {
    block.dataset.processed = 'true'
    // The fence renderer escaped the source into textContent — reading it
    // back yields the raw mermaid source, never markup.
    const source = block.textContent ?? ''
    const renderId = `trak-mermaid-${mermaidSeq++}`
    try {
      const { svg } = await mermaid.render(renderId, source)
      const wrap = document.createElement('div')
      wrap.className = 'mermaid-diagram'
      wrap.innerHTML = svg // mermaid output, sanitised under securityLevel: strict
      block.replaceWith(wrap)
    } catch (err) {
      // mermaid.render can leave an orphaned error element in <body>; remove it.
      document.getElementById(renderId)?.remove()
      document.getElementById(`d${renderId}`)?.remove()
      // Fallback: keep the raw source visible as a plain code block.
      const note = document.createElement('div')
      note.className = 'mermaid-error-note'
      note.textContent = `mermaid: ${err instanceof Error ? err.message : String(err)}`
      block.classList.remove('mermaid')
      block.classList.add('mermaid-error')
      block.before(note)
    }
  }
}
