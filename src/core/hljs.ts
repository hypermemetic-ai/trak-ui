// The lazy highlight.js chunk — only ever loaded via dynamic import from
// src/core/highlight.ts, and only when a page actually contains a fence in
// a language we highlight. Vite code-splits this module (core + grammars)
// out of the main bundle, so non-doc pages pay nothing.
//
// Languages are the TE-13 contract set: rust, haskell, typescript (covers
// tsx), javascript, json, bash/shell, toml (via the ini grammar, which is
// hljs's TOML home), yaml, sql, python. Adding a language = import +
// register here, plus an alias entry in highlight.ts.

import hljs from 'highlight.js/lib/core'
import rust from 'highlight.js/lib/languages/rust'
import haskell from 'highlight.js/lib/languages/haskell'
import typescript from 'highlight.js/lib/languages/typescript'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import bash from 'highlight.js/lib/languages/bash'
import ini from 'highlight.js/lib/languages/ini'
import yaml from 'highlight.js/lib/languages/yaml'
import sql from 'highlight.js/lib/languages/sql'
import python from 'highlight.js/lib/languages/python'

hljs.registerLanguage('rust', rust)
hljs.registerLanguage('haskell', haskell)
hljs.registerLanguage('typescript', typescript)
hljs.registerLanguage('javascript', javascript)
hljs.registerLanguage('json', json)
hljs.registerLanguage('bash', bash)
hljs.registerLanguage('ini', ini)
hljs.registerLanguage('yaml', yaml)
hljs.registerLanguage('sql', sql)
hljs.registerLanguage('python', python)

export default hljs
