// Pure logic for the global search palette (TE-14: command-palette over
// everything).
//
// Two-tier search: instant client-side fuzzy over every LOADED facet
// (titles + ids, the union map plus the root summaries), merged with
// server-side reach over everything else via facet.grep. facet.search's
// FTS index is corrupted — grep is the only server-side path.
//
// Framework-free and DOM-free — bun-testable. The SearchPalette component
// wires these into SolidJS signals; localStorage recents I/O lives there.

// ─── Candidates & results ───────────────────────────────────────────────────

/** One searchable facet: from the loaded union, the root summaries, or a
 *  server grep hit. */
export interface SearchEntry {
  id: string
  title: string
  status: string
}

export interface RankedResult extends SearchEntry {
  score: number
  /** From the server reach (facet.grep) rather than the loaded corpus. */
  remote: boolean
}

// ─── Fuzzy scoring ──────────────────────────────────────────────────────────

const isWordChar = (ch: string): boolean => /[a-z0-9]/i.test(ch)

/**
 * Score one query word against lowercased text. Substring matches dominate:
 * exact-prefix > word-boundary > mid-word, earlier is better, longer words
 * count for more. Non-substring queries fall back to subsequence matching
 * (contiguous runs score quadratically-ish so "tighter" matches win).
 * Returns null when the word doesn't match at all.
 */
export function scoreWord(word: string, text: string): number | null {
  if (word.length === 0) return null
  const idx = text.indexOf(word)
  if (idx >= 0) {
    let s = 100
    if (idx === 0) s += 40
    else if (!isWordChar(text[idx - 1]!)) s += 20
    s -= Math.min(idx, 50) * 0.5
    s += Math.min(word.length * 2, 30)
    return s
  }
  // Subsequence fallback — every char in order, runs rewarded.
  let ti = 0
  let s = 0
  let run = 0
  for (const ch of word) {
    const found = text.indexOf(ch, ti)
    if (found < 0) return null
    run = found === ti && ti > 0 ? run + 1 : 1
    s += run
    ti = found + 1
  }
  return s
}

/**
 * Multi-word AND fuzzy score over a title: every whitespace-separated query
 * word must match (substring or subsequence); the score is the sum. Null =
 * no match. Case-insensitive.
 */
export function fuzzyScore(query: string, title: string): number | null {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return null
  const t = title.toLowerCase()
  let total = 0
  for (const w of words) {
    const s = scoreWord(w, t)
    if (s === null) return null
    total += s
  }
  return total
}

/** Id matches: typing a uuid (or its first chars) finds the facet. */
const ID_SCORE = 500

/**
 * Rank the LOADED corpus against a query: title fuzzy + id-prefix matches,
 * best first, capped at `limit`. Ties break shorter-title-first (the query
 * covers more of it), then alphabetically (stable for tests).
 */
export function searchLoaded(
  entries: readonly SearchEntry[],
  query: string,
  limit: number,
): RankedResult[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const out: RankedResult[] = []
  for (const e of entries) {
    const idHit = e.id.toLowerCase().startsWith(q)
    const s = fuzzyScore(q, e.title)
    if (s === null && !idHit) continue
    out.push({ ...e, score: idHit ? ID_SCORE : s!, remote: false })
  }
  out.sort(
    (a, b) =>
      b.score - a.score ||
      a.title.length - b.title.length ||
      a.title.localeCompare(b.title),
  )
  return out.slice(0, limit)
}

/**
 * Merge server grep hits under the loaded results: drop ids the loaded tier
 * already ranked, score the rest by title fuzzy (body-only grep hits score
 * 0 — still reachable, ranked last), cap at `limit`.
 */
export function mergeServerResults(
  loaded: readonly RankedResult[],
  server: readonly SearchEntry[],
  query: string,
  limit: number,
): RankedResult[] {
  const seen = new Set(loaded.map((r) => r.id))
  const extra: RankedResult[] = []
  for (const e of server) {
    if (seen.has(e.id)) continue
    seen.add(e.id)
    extra.push({ ...e, score: fuzzyScore(query, e.title) ?? 0, remote: true })
  }
  extra.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
  return [...loaded, ...extra].slice(0, limit)
}

// ─── facet.grep pattern ─────────────────────────────────────────────────────

/** Escape a user query into a literal regex fragment. */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * The server-reach grep pattern for a query: case-insensitive, words joined
 * by "anything between" so "plexus flow" still hits "PLEXUS-FLOW: how it
 * flows". The query is escaped — users type titles, not regexes.
 */
export function grepPattern(query: string): string {
  const words = query.trim().split(/\s+/).filter(Boolean)
  return '(?i)' + words.map(escapeRegExp).join('.*')
}

// ─── Recently visited (empty-query view) ────────────────────────────────────

export interface RecentEntry {
  id: string
  title: string
}

export const RECENTS_MAX = 8

/**
 * Push a visit onto the recents list: newest first, deduped by id, capped.
 * A visit with an empty title keeps the previous snapshot's title (deep
 * links may record before the facet body arrives).
 */
export function pushRecent(
  list: readonly RecentEntry[],
  visit: RecentEntry,
  max: number = RECENTS_MAX,
): RecentEntry[] {
  const prev = list.find((r) => r.id === visit.id)
  const title = visit.title || prev?.title || ''
  const next = [{ id: visit.id, title }, ...list.filter((r) => r.id !== visit.id)]
  return next.slice(0, max)
}
