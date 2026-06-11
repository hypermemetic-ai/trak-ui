// Unit tests for src/core/markdown.ts — the pure (DOM-free) half of the
// markdown pipeline. Mermaid SVG rendering needs a browser and is covered by
// tests/markdown-screenshots.spec.ts against the `/?md-fixture` dev page.

import { describe, expect, test } from 'bun:test'
import { renderMarkdown } from '../src/core/markdown'

describe('renderMarkdown', () => {
  test('renders headings and paragraphs', () => {
    const html = renderMarkdown('# Title\n\nbody text')
    expect(html).toContain('<h1>Title</h1>')
    expect(html).toContain('<p>body text</p>')
  })

  test('renders GFM tables', () => {
    const html = renderMarkdown('| a | b |\n|---|---|\n| 1 | 2 |')
    expect(html).toContain('<table>')
    expect(html).toContain('<th>a</th>')
    expect(html).toContain('<td>2</td>')
  })

  test('renders fenced code blocks (known langs tagged for TE-13 highlighting)', () => {
    const html = renderMarkdown('```haskell\nmain :: IO ()\n```')
    expect(html).toContain('<pre><code class="language-haskell" data-hl="haskell">')
  })

  test('renders task lists with disabled checkboxes', () => {
    const html = renderMarkdown('- [x] done\n- [ ] open')
    expect(html).toContain('task-list-item')
    expect(html).toContain('checked=""')
    expect(html).toContain('disabled=""')
  })

  test('escapes raw HTML (html: false) — no script injection', () => {
    const html = renderMarkdown('hello <script>alert(1)</script> <img src=x onerror=alert(1)>')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;script&gt;')
  })

  test('mermaid fences become pre.mermaid placeholders with escaped source', () => {
    const html = renderMarkdown('```mermaid\ngraph TD\n  A --> B\n```')
    expect(html).toContain('<pre class="mermaid">')
    // The arrow must be HTML-escaped inside the placeholder.
    expect(html).toContain('A --&gt; B')
    expect(html).not.toContain('A --> B')
  })

  test('mermaid fence containing markup cannot escape the placeholder', () => {
    const html = renderMarkdown('```mermaid\ngraph TD\n  A["</pre><script>alert(1)</script>"]\n```')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
  })

  test('non-mermaid fences use the default renderer', () => {
    const html = renderMarkdown('```\nplain\n```')
    expect(html).toContain('<pre><code>plain')
    expect(html).not.toContain('class="mermaid"')
  })

  test('bare UUIDs become facet links', () => {
    const id = 'f0ad0c28-f76e-441d-854a-648095fad08e'
    const html = renderMarkdown(`see ${id} for details`)
    expect(html).toContain(`data-facet-id="${id}"`)
    expect(html).toContain('class="facet-link"')
    expect(html).toContain('see ')
    expect(html).toContain(' for details')
  })

  test('multiple UUIDs in one line each get a link', () => {
    const a = '11111111-2222-3333-4444-555555555555'
    const b = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const html = renderMarkdown(`${a} blocks ${b}`)
    expect(html).toContain(`data-facet-id="${a}"`)
    expect(html).toContain(`data-facet-id="${b}"`)
  })

  test('non-UUID hex runs are left alone', () => {
    const html = renderMarkdown('hash deadbeef-cafe is not a uuid')
    expect(html).not.toContain('facet-link')
  })

  test('linkify turns bare URLs into anchors', () => {
    const html = renderMarkdown('see https://example.com today')
    expect(html).toContain('<a href="https://example.com">')
  })
})
