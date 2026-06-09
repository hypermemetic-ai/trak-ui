import { render } from 'solid-js/web'
import { App } from './App'
import './styles.css'

const root = document.getElementById('root')
if (!root) throw new Error('#root not found')

// Dev-only markdown/mermaid fixture at `/?md-fixture` — verifies the
// renderer without creating test facets in trak. Dead-code-eliminated from
// production builds (import.meta.env.DEV is statically false there).
if (import.meta.env.DEV && new URLSearchParams(location.search).has('md-fixture')) {
  void import('./dev/MarkdownFixture').then(({ MarkdownFixture }) => {
    render(() => <MarkdownFixture />, root)
  })
} else {
  render(() => <App />, root)
}
