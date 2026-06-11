// Playwright journey for TE-14 — global search: a Cmd/Ctrl-K command palette
// over EVERYTHING (loaded fuzzy tier + server grep reach).
//
// The acceptance is literal: a fresh session that never expanded the spec
// root → Cmd-K "flow" → PLEXUS-FLOW found (server reach) → Enter lands on
// its dossier (TE-11 lazy root load). Also: a Portfolio entry and a deep
// Workload leaf by partial title, recents on empty query, and the visible
// shell control.
//
// Assumes vite on :3300 (playwright.config.ts) and trak live on :44107.

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots'
mkdirSync(SHOTS, { recursive: true })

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

/** Arrow the palette cursor onto a result row, then Enter. Re-reads the
 *  cursor position each step — late server flushes can re-rank the list
 *  mid-walk, so a blind press-N-times walk would overshoot. */
async function chooseRow(page: Page, rowId: string): Promise<void> {
  await expect(page.locator('.search-footer-reach')).toHaveText('searches all roots', {
    timeout: 30000,
  })
  const state = async (): Promise<{ target: number; cursor: number }> =>
    page.evaluate((id) => {
      const els = [...document.querySelectorAll('.search-row')]
      return {
        target: els.findIndex((el) => el.getAttribute('data-result-id') === id),
        cursor: els.findIndex((el) => el.classList.contains('active')),
      }
    }, rowId)
  expect((await state()).target, `result ${rowId} present in the palette`).toBeGreaterThanOrEqual(0)
  for (let step = 0; step < 60; step++) {
    const { target, cursor } = await state()
    if (target >= 0 && cursor === target) break
    await page.keyboard.press(target > cursor ? 'ArrowDown' : 'ArrowUp')
  }
  await expect(
    page.locator(`.search-row[data-result-id="${rowId}"]`),
  ).toHaveClass(/active/)
  await page.keyboard.press('Enter')
}

test('TE-14: Cmd-K "flow" finds PLEXUS-FLOW from a fresh session (never-expanded spec root) → Enter lands on its dossier', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
  await boot(page)

  // Fresh session: only Workload is loaded; the spec root never expanded.
  const loaded = await page.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = (window as any).__trakStore
    return [...s.loadedRoots()] as string[]
  })
  expect(loaded).toHaveLength(1)

  // ── Cmd/Ctrl-K opens the palette ─────────────────────────────────────────
  await page.keyboard.press('ControlOrMeta+k')
  const palette = page.locator('.search-palette')
  await expect(palette).toBeVisible()
  await expect(palette.locator('.search-input')).toBeFocused()
  await page.screenshot({ path: '/tmp/te14-palette-empty.png' })
  await page.screenshot({ path: `${SHOTS}/te14-palette-empty.png` })

  // ── type "flow" → PLEXUS-FLOW streams in from the server reach ──────────
  // (by id: TE-17's title also mentions PLEXUS-FLOW and ranks nearby)
  const FLOW_ID = '06f133d7-3aa8-4432-8b0c-aa6f76d7e518'
  await palette.locator('.search-input').fill('flow')
  const flowRow = palette.locator(`.search-row[data-result-id="${FLOW_ID}"]`)
  await expect(flowRow).toBeVisible({ timeout: 30000 })
  await expect(flowRow).toContainText('PLEXUS-FLOW')
  // The row names its root (resolved over RPC for remote hits).
  await expect(flowRow.locator('.search-row-root')).toContainText('Plexus', {
    timeout: 30000,
  })
  await page.screenshot({ path: '/tmp/te14-palette-results.png' })
  await page.screenshot({ path: `${SHOTS}/te14-palette-results.png` })

  // ── Enter lands on the PLEXUS-FLOW dossier ───────────────────────────────
  const flowId = FLOW_ID
  await chooseRow(page, flowId)
  await expect(palette).not.toBeVisible()
  expect(new URL(page.url()).pathname).toBe(`/f/${flowId}`)
  await expect(page.locator('.dossier-title')).toContainText('PLEXUS-FLOW', {
    timeout: 30000,
  })
  // TE-11 machinery: the containing root lazy-loads → context DAG appears.
  await expect(
    page.locator(`.dossier-ctx-dag [data-ctx-node="${flowId}"]`),
  ).toBeVisible({ timeout: 30000 })
  await page.screenshot({ path: `${SHOTS}/te14-flow-dossier.png` })
})

test('TE-14: partial titles find a Portfolio entry and a deep Workload leaf; empty query shows recents; the shell control opens the palette', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
  await boot(page)

  // ── the visible shell control opens the same palette ─────────────────────
  await page.locator('.search-trigger').click()
  const palette = page.locator('.search-palette')
  await expect(palette).toBeVisible()

  // ── a Portfolio entry by partial title (server reach — unloaded root) ────
  await palette.locator('.search-input').fill('schema explorer')
  const gammaRow = palette.locator('.search-row', { hasText: 'plexus-gamma' })
  await expect(gammaRow).toBeVisible({ timeout: 30000 })
  await gammaRow.click()
  await expect(page.locator('.dossier-title')).toContainText('plexus-gamma', {
    timeout: 30000,
  })

  // ── a deep Workload leaf by partial title (instant, loaded corpus) ───────
  await page.keyboard.press('ControlOrMeta+k')
  await palette.locator('.search-input').fill('global search')
  const leafRow = palette.locator('.search-row', { hasText: 'TE-14' })
  await expect(leafRow).toBeVisible({ timeout: 15000 })
  // Loaded-tier hits carry a parent breadcrumb from the union index.
  await expect(leafRow.locator('.search-row-parent')).toContainText('TRAK-EXEC')
  await expect(leafRow.locator('.search-row-root')).toContainText('Workload')
  await leafRow.click()
  await expect(page.locator('.dossier-title')).toContainText('TE-14', {
    timeout: 30000,
  })

  // ── empty query: the recents list carries the visits we just made ───────
  await page.keyboard.press('ControlOrMeta+k')
  await expect(palette.locator('.search-section-label')).toContainText(
    'recently visited',
  )
  const recentTitles = await palette
    .locator('.search-row .search-row-title')
    .allTextContents()
  expect(recentTitles.join('\n')).toContain('TE-14')
  expect(recentTitles.join('\n')).toContain('plexus-gamma')

  // Enter on the top recent (the last visit) navigates straight back.
  await page.keyboard.press('Enter')
  await expect(palette).not.toBeVisible()
  await expect(page.locator('.dossier-title')).toContainText('TE-14')

  // Esc closes without navigating.
  await page.keyboard.press('ControlOrMeta+k')
  await expect(palette).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(palette).not.toBeVisible()
})
