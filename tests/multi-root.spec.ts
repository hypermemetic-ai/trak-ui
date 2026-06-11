// Playwright journey for TE-11 — the app shows EVERYTHING: every
// non-archived root first-class, not just Workload.
//
// The journey (read-only, live data, no smoke facets):
//   land on `/` → the Workload dossier is still the default and intact →
//   the navigator lists every live root (Workload first, spec registry +
//   Portfolio present) → the home dossier carries the other-roots strip →
//   expand the spec root in the navigator (lazy tree load) → open the
//   PLEXUS-FEAT-OVERVIEW learning doc → markdown + mermaid render, crumbs
//   head at the SPEC root → deep-link reload of that dossier (cold app
//   state resolves the containing root) → a Portfolio entry dossier renders
//   with its meta row → the DAG canvas root picker switches trees → back to
//   the Workload default.
//
// Assumes vite on :3300 (playwright.config.ts) and trak live on :44107.

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots'
mkdirSync(SHOTS, { recursive: true })

/** Boot — the default destination is the Workload dossier. */
async function boot(page: Page, path = '/'): Promise<void> {
  await page.goto(path)
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 2000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
  await page.waitForSelector('.dossier-title', { timeout: 30000 })
}

interface RootInfo {
  id: string
  title: string
  status: string
  childCount: number
}

/** Wait for root discovery and return the live root list (Workload first). */
async function rootsLoaded(page: Page): Promise<RootInfo[]> {
  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const s = (window as any).__trakStore
          return s ? (s.roots().length as number) : 0
        }),
      { timeout: 30000 },
    )
    .toBeGreaterThanOrEqual(3)
  return page.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (window as any).__trakStore.roots() as RootInfo[]
  })
}

test('multi-root journey: navigator shows every live root → spec doc (mermaid) → portfolio entry (meta) → canvas root picker → Workload home intact', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))

  // ── 1. "/" is still the Workload dossier ─────────────────────────────────
  await boot(page)
  expect(new URL(page.url()).pathname).toBe('/')
  const doc = page.locator('.dossier-doc')
  await expect(doc.locator('.dossier-title')).toContainText('Workload')

  // ── 2. discovery: every live root, dynamically (no hardcoded ids) ────────
  const roots = await rootsLoaded(page)
  const workload = roots[0]!
  expect(workload.title).toContain('Workload')
  const spec = roots.find((r) => /spec registry/i.test(r.title))
  const portfolio = roots.find((r) => /portfolio/i.test(r.title))
  expect(spec, 'the Plexus spec registry root is live').toBeTruthy()
  expect(portfolio, 'the Portfolio root is live').toBeTruthy()
  for (const r of roots) expect(r.status.toLowerCase()).not.toBe('archived')

  // ── 3. navigator: one top-level section per root, Workload first ─────────
  const sections = page.locator('.dossier-nav-root')
  await expect(sections).toHaveCount(roots.length)
  const order = await sections.evaluateAll((els) =>
    els.map((el) => el.getAttribute('data-root-id')),
  )
  expect(order[0]).toBe(workload.id)
  expect(order).toContain(spec!.id)
  expect(order).toContain(portfolio!.id)
  // Workload expanded by default; the others collapsed (lazy).
  await expect(
    page.locator(`.dossier-nav-root[data-root-id="${workload.id}"]`),
  ).not.toHaveClass(/collapsed/)
  await expect(
    page.locator(`.dossier-nav-root[data-root-id="${spec!.id}"]`),
  ).toHaveClass(/collapsed/)

  // The home dossier names the other roots with counts, one click away.
  const strip = page.locator('.dossier-roots-strip')
  await expect(strip).toBeVisible()
  await expect(strip.locator(`[data-root-chip="${spec!.id}"]`)).toBeVisible()
  await expect(strip.locator(`[data-root-chip="${portfolio!.id}"]`)).toBeVisible()
  await expect(
    strip.locator(`[data-root-chip="${portfolio!.id}"] .dossier-root-chip-count`),
  ).not.toHaveText('0')

  await page.screenshot({ path: `${SHOTS}/te11-multi-root-navigator.png` })
  await page.screenshot({ path: '/tmp/te11-navigator.png' })

  // ── 4. expand the spec root in the navigator → lazy tree load ────────────
  const specSection = page.locator(`.dossier-nav-root[data-root-id="${spec!.id}"]`)
  await specSection.locator('.dossier-nav-chev').click()
  // Items appear once the subtree grep lands.
  const featItem = specSection.locator('.dossier-nav-item', {
    hasText: 'PLEXUS-FEAT-OVERVIEW',
  })
  await expect(featItem).toBeVisible({ timeout: 30000 })

  // ── 5. the FEAT-OVERVIEW dossier: markdown + mermaid, spec-rooted crumbs ──
  await featItem.click()
  await expect(doc.locator('.dossier-title')).toContainText('PLEXUS-FEAT-OVERVIEW')
  const featId = new URL(page.url()).pathname.replace('/f/', '')
  expect(featId.length).toBeGreaterThan(0)
  await expect(doc.locator('.markdown-body').first()).toBeVisible()
  await expect(doc.locator('.markdown-body .mermaid-diagram svg').first()).toBeVisible({
    timeout: 20000,
  })
  // Crumb head is the SPEC root (its own tree), not Workload.
  await expect(doc.locator('.dossier-crumbs .crumb').first()).toContainText('Plexus')
  // TE-10 context: the doc sits among its siblings in the spec apex's DAG.
  await expect(doc.locator(`.dossier-ctx-dag [data-ctx-node="${featId}"]`)).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/te11-feat-overview.png`, fullPage: false })
  await page.screenshot({ path: '/tmp/te11-feat-overview.png' })

  // ── 6. deep-link reload: cold state resolves the containing root ─────────
  await page.reload()
  await page.waitForSelector('.dossier-title', { timeout: 30000 })
  await expect(page.locator('.dossier-title')).toContainText('PLEXUS-FEAT-OVERVIEW', {
    timeout: 15000,
  })
  await expect(
    page.locator('.markdown-body .mermaid-diagram svg').first(),
  ).toBeVisible({ timeout: 20000 })
  // The containing root loads lazily → children/context arrive.
  await expect(
    page.locator(`.dossier-ctx-dag [data-ctx-node="${featId}"]`),
  ).toBeVisible({ timeout: 30000 })

  // ── 7. a Portfolio entry-point dossier renders with its meta ─────────────
  const pfSection = page.locator(`.dossier-nav-root[data-root-id="${portfolio!.id}"]`)
  await pfSection.locator('.dossier-nav-root-name').click()
  await expect(doc.locator('.dossier-title')).toContainText('Portfolio')
  // Open the first entry from the sub-issues list.
  const firstEntry = doc.locator('.dossier-sub-row').first()
  await expect(firstEntry).toBeVisible({ timeout: 30000 })
  await firstEntry.click()
  await expect(doc.locator('.dossier-meta-row')).toBeVisible()
  await expect(doc.locator('.dossier-meta-chip[data-meta-key="tags"]')).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/te11-portfolio-entry.png` })

  // ── 8. the DAG canvas root picker switches trees ──────────────────────────
  await page.getByRole('button', { name: 'DAG', exact: true }).click()
  await expect(page.locator('.dag-scope-title')).toContainText('Workload')
  const picker = page.locator('.dag-root-pick')
  await expect(picker).toBeVisible()
  await picker.selectOption(portfolio!.id)
  await expect(page.locator('.dag-scope-title')).toContainText('Portfolio')
  await expect(page.locator('.dag-scope')).toHaveAttribute(
    'data-scope-id',
    portfolio!.id,
  )
  expect(new URL(page.url()).search).toContain(`root=${portfolio!.id}`)
  // Portfolio entry cards materialize on the canvas.
  await expect
    .poll(
      async () =>
        page.evaluate(() => document.querySelectorAll('.dag-node').length),
      { timeout: 30000 },
    )
    .toBeGreaterThan(10)
  await page.screenshot({ path: `${SHOTS}/te11-canvas-portfolio.png` })

  // Switch back: the Workload tree returns and ?root= leaves the URL.
  await picker.selectOption(workload.id)
  await expect(page.locator('.dag-scope-title')).toContainText('Workload')
  expect(new URL(page.url()).search).not.toContain('root=')

  // ── 9. the Workload home is still the default, intact ────────────────────
  await page.getByRole('button', { name: 'Workload', exact: true }).click()
  expect(new URL(page.url()).pathname).toBe('/')
  await expect(doc.locator('.dossier-title')).toContainText('Workload')
  await expect(doc.locator('.dossier-progress')).toBeVisible()
  await expect(doc.locator('.dossier-dag-panel svg')).toBeVisible()
})
