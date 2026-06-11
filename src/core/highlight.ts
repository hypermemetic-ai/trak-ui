// Syntax highlighting for fenced code blocks (TE-13).
//
// Mirrors the mermaid pipeline's shape exactly:
//   * the markdown fence renderer (src/core/markdown.ts) tags fences whose
//     info string resolves to a known language with `data-hl="<canonical>"`;
//     the code itself is HTML-escaped into textContent, never markup.
//   * after mount, `highlightCodeIn` finds tagged blocks, lazy-imports the
//     highlight.js chunk (src/core/hljs.ts) on FIRST use only, reads each
//     block's textContent back (raw source — escaping round-trips), and
//     replaces the block's children with hljs token spans.
//
// XSS posture — same standard as the rest of the renderer: highlight.js
// builds its output from the source STRING we hand it, escaping every code
// character itself (`<span class="hljs-keyword">fn</span>` etc.). No
// user-authored HTML is ever parsed as markup: unknown/untagged fences are
// never touched, and `data-hl` values come from the closed alias table
// below, not from the fence info string.
//
// Unknown or untagged fences render plain — resolveHighlightLanguage
// returns null, markdown.ts falls through to the default fence renderer,
// and this module never even loads highlight.js for them.

type Hljs = typeof import('./hljs').default

/**
 * Fence info string → canonical highlight.js language name, or null when we
 * don't highlight it. Pure; the closed value set doubles as the data-hl
 * attribute whitelist.
 */
export function resolveHighlightLanguage(info: string): string | null {
  // markdown-it's `info` is everything after the backticks; the language is
  // the first whitespace-delimited word (e.g. "rust,ignore" won't match —
  // strip a trailing attribute list conservatively on `,` too).
  const word = info.trim().split(/\s+/)[0]?.split(',')[0]?.toLowerCase() ?? ''
  if (word === '') return null
  switch (word) {
    case 'rust':
    case 'rs':
      return 'rust'
    case 'haskell':
    case 'hs':
      return 'haskell'
    case 'typescript':
    case 'ts':
    case 'tsx':
      return 'typescript'
    case 'javascript':
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return 'javascript'
    case 'json':
    case 'jsonc':
      return 'json'
    case 'bash':
    case 'sh':
    case 'shell':
    case 'zsh':
      return 'bash'
    case 'toml':
    case 'ini':
      return 'ini' // hljs ships TOML inside the ini grammar
    case 'yaml':
    case 'yml':
      return 'yaml'
    case 'sql':
      return 'sql'
    case 'python':
    case 'py':
      return 'python'
    default:
      return null
  }
}

// highlight.js is loaded lazily and exactly once, mermaid-style. ~55 kB of
// core+grammars stays out of the main bundle until a doc page needs it.
let hljsPromise: Promise<Hljs> | null = null
function ensureHljs(): Promise<Hljs> {
  if (hljsPromise) return hljsPromise
  hljsPromise = import('./hljs').then((m) => m.default)
  return hljsPromise
}

/**
 * Highlight every `code[data-hl]` block inside `container`. Safe to call
 * repeatedly (processed blocks are tagged `data-highlighted`); a no-op —
 * without even importing highlight.js — when the container has no tagged
 * blocks. Per-block try/catch: a grammar failure leaves that block plain,
 * never blanks the pane.
 */
export async function highlightCodeIn(container: HTMLElement): Promise<void> {
  const blocks = Array.from(
    container.querySelectorAll<HTMLElement>('code[data-hl]:not([data-highlighted])'),
  )
  if (blocks.length === 0) return
  const hljs = await ensureHljs()

  for (const block of blocks) {
    block.dataset.highlighted = 'true'
    const language = block.dataset.hl ?? ''
    if (!hljs.getLanguage(language)) continue // stale/foreign tag — stay plain
    // textContent round-trips the fence renderer's escaping: this is the raw
    // source string, never markup.
    const source = block.textContent ?? ''
    try {
      const { value } = hljs.highlight(source, { language, ignoreIllegals: true })
      // `value` is hljs-generated: escaped code text wrapped in class-only
      // spans. Same trust level as mermaid's sanitised SVG output.
      block.innerHTML = value
      block.classList.add('hljs')
    } catch {
      // Leave the block as plain escaped text.
    }
  }
}
