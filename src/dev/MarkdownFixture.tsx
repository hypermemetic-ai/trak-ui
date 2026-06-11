// Dev-only markdown/mermaid fixture — reachable at `/?md-fixture` under
// `vite dev` (never bundled in production builds; see src/index.tsx).
//
// Exists because we must not create test facets in trak: this page exercises
// the full markdown pipeline — tables, task lists, code fences, UUID links,
// a valid mermaid diagram, and an intentionally broken one to prove the
// parse-error fallback — without touching the live backend.

import { MarkdownBody } from '../components/MarkdownBody'

const FIXTURE = `# Markdown fixture

Linear-style rendering check. Inline \`code\`, **bold**, *italic*,
a [link](https://example.com), and a bare facet UUID:
f0ad0c28-f76e-441d-854a-648095fad08e.

Raw HTML must be escaped, not injected: <script>alert('xss')</script>
<img src=x onerror=alert(1)>

## Table

| Tier | Facet | Status | Notes |
|------|-------|--------|-------|
| invariant | spec-inv-auth | active | tokens flow on upgrade |
| subsystem | spec-sub-cache | active | two-level manifest |
| feature | spec-feat-merge | decided | three-way merge, "default" key |

## Task list

- [x] markdown-it wired
- [x] mermaid lazy-init
- [ ] keychain resolver (SELF-8)

## Code blocks (TE-13: highlighted langs, plus untagged/unknown stay plain)

\`\`\`haskell
validateIRCache :: IRCacheManifest -> IO CacheStatus
validateIRCache manifest = do
  freshSchemaHash <- fetchSchemaFromBackend
  pure CacheHit
\`\`\`

\`\`\`rust
/// Three-way merge with conflict detection.
pub fn merge(base: &str, ours: &str) -> Result<String, MergeError> {
    let hash = blake3::hash(base.as_bytes());
    Ok(format!("{hash}: {}", ours.len()))
}
\`\`\`

\`\`\`typescript
export function resolve(info: string): string | null {
  const word = info.trim().toLowerCase()
  return word === 'rust' ? 'rust' : null // closed set
}
\`\`\`

\`\`\`json
{ "plugins": { "default": { "irHash": "abc123", "cached": true } } }
\`\`\`

\`\`\`bash
synapse-cc typescript substrate -o /tmp/client && echo "done"
\`\`\`

Untagged fence — must stay plain (no token spans):

\`\`\`
plain text fence: <not> highlighted, &amp; untouched
\`\`\`

Unknown language — must stay plain too:

\`\`\`brainfuck
++++++++[>++++[>++>+++<<-]<-]
\`\`\`

## Mermaid — valid

\`\`\`mermaid
graph TD
  A[synapse] -->|IR json| B[hub-codegen]
  B --> C{cache hit?}
  C -->|yes| D[skip]
  C -->|no| E[three-way merge]
  E --> F[client code]
\`\`\`

## Mermaid — intentionally broken (must fall back, not blank the page)

\`\`\`mermaid
graph TD
  A --> B -->
  this is (((not))) valid mermaid
\`\`\`

> Content after the broken diagram must still render.
`

export function MarkdownFixture() {
  return (
    <div style={{ display: 'flex', 'justify-content': 'center', overflow: 'auto', height: '100%' }}>
      <aside class="detail-panel" style={{ width: '560px', border: 'none' }}>
        <h2>md-fixture</h2>
        <MarkdownBody
          source={FIXTURE}
          onNavigate={(id) => {
            // eslint-disable-next-line no-console
            console.log('[md-fixture] navigate to facet', id)
          }}
        />
      </aside>
    </div>
  )
}
