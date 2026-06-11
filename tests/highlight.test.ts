// Unit tests for the pure half of TE-13 syntax highlighting:
//   * resolveHighlightLanguage — fence info → canonical language (closed set)
//   * the markdown fence renderer's data-hl tagging + escaping
// The DOM half (lazy hljs load, token spans) runs in the browser and is
// covered by tests/code-highlight.spec.ts.

import { describe, expect, test } from 'bun:test'
import { resolveHighlightLanguage } from '../src/core/highlight'
import { renderMarkdown } from '../src/core/markdown'

describe('resolveHighlightLanguage', () => {
  test('canonical names resolve to themselves', () => {
    for (const lang of [
      'rust',
      'haskell',
      'typescript',
      'javascript',
      'json',
      'bash',
      'yaml',
      'sql',
      'python',
    ]) {
      expect(resolveHighlightLanguage(lang)).toBe(lang)
    }
  })

  test('aliases map to canonical names', () => {
    expect(resolveHighlightLanguage('rs')).toBe('rust')
    expect(resolveHighlightLanguage('hs')).toBe('haskell')
    expect(resolveHighlightLanguage('ts')).toBe('typescript')
    expect(resolveHighlightLanguage('tsx')).toBe('typescript')
    expect(resolveHighlightLanguage('js')).toBe('javascript')
    expect(resolveHighlightLanguage('jsx')).toBe('javascript')
    expect(resolveHighlightLanguage('sh')).toBe('bash')
    expect(resolveHighlightLanguage('shell')).toBe('bash')
    expect(resolveHighlightLanguage('zsh')).toBe('bash')
    expect(resolveHighlightLanguage('yml')).toBe('yaml')
    expect(resolveHighlightLanguage('py')).toBe('python')
    expect(resolveHighlightLanguage('toml')).toBe('ini')
  })

  test('case-insensitive, whitespace-tolerant, attribute-tolerant', () => {
    expect(resolveHighlightLanguage('RUST')).toBe('rust')
    expect(resolveHighlightLanguage('  TypeScript  ')).toBe('typescript')
    expect(resolveHighlightLanguage('rust ignore')).toBe('rust')
    expect(resolveHighlightLanguage('rust,ignore')).toBe('rust')
  })

  test('unknown and empty info return null — never guess-highlight', () => {
    expect(resolveHighlightLanguage('')).toBeNull()
    expect(resolveHighlightLanguage('   ')).toBeNull()
    expect(resolveHighlightLanguage('brainfuck')).toBeNull()
    expect(resolveHighlightLanguage('mermaid')).toBeNull()
    expect(resolveHighlightLanguage('c++')).toBeNull()
    expect(resolveHighlightLanguage('"><img src=x onerror=alert(1)>')).toBeNull()
  })
})

describe('renderMarkdown fence tagging (data-hl)', () => {
  test('known language fences carry the canonical data-hl tag', () => {
    const html = renderMarkdown('```rust\nfn main() {}\n```')
    expect(html).toContain('<pre><code class="language-rust" data-hl="rust">')
  })

  test('aliases are tagged with the canonical name, not the raw info', () => {
    const html = renderMarkdown('```tsx\nconst x = 1\n```')
    expect(html).toContain('data-hl="typescript"')
    expect(html).not.toContain('data-hl="tsx"')
  })

  test('code content inside tagged fences is HTML-escaped', () => {
    const html = renderMarkdown('```rust\nlet x = a < b && c > d; // "quote"\n```')
    expect(html).toContain('a &lt; b &amp;&amp; c &gt; d')
    expect(html).not.toContain('a < b')
  })

  test('unknown-language fences fall through untagged', () => {
    const html = renderMarkdown('```brainfuck\n+++\n```')
    expect(html).not.toContain('data-hl')
    expect(html).toContain('language-brainfuck') // default renderer's class survives
  })

  test('untagged fences fall through untagged', () => {
    const html = renderMarkdown('```\nplain\n```')
    expect(html).not.toContain('data-hl')
    expect(html).toContain('<pre><code>plain')
  })

  test('mermaid fences keep their existing pipeline (no data-hl)', () => {
    const html = renderMarkdown('```mermaid\ngraph TD\n  A --> B\n```')
    expect(html).toContain('<pre class="mermaid">')
    expect(html).not.toContain('data-hl')
  })
})
