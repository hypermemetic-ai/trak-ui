import { test, expect } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SCREENSHOTS = 'tests/screenshots'
mkdirSync(SCREENSHOTS, { recursive: true })

// The dev-only markdown/mermaid fixture (`/?md-fixture`, see src/index.tsx)
// verifies the renderer without creating test facets in trak. Panel-level
// markdown rendering against live facets is covered by dag.spec.ts flow 6.
test('md-fixture: mermaid renders, broken diagram falls back', async ({ page }) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))

  await page.goto('/?md-fixture')
  const body = page.locator('.markdown-body')
  await expect(body).toBeVisible({ timeout: 10000 })

  // Valid diagram → inline SVG (mermaid is lazy-loaded, allow time).
  await expect(body.locator('.mermaid-diagram svg')).toBeVisible({ timeout: 20000 })

  // Broken diagram → error note + raw source fallback, page not blanked.
  await expect(body.locator('.mermaid-error-note')).toBeVisible()
  await expect(body.locator('pre.mermaid-error')).toContainText('(((not))) valid mermaid')

  // Content after the broken diagram still rendered.
  await expect(body.locator('blockquote')).toContainText('must still render')

  // Raw HTML in the source was escaped, not injected.
  expect(await page.locator('.markdown-body script').count()).toBe(0)

  // Tables and task lists present.
  await expect(body.locator('table th').first()).toContainText('Tier')
  expect(await body.locator('input[type="checkbox"]').count()).toBe(3)

  await page.screenshot({ path: `${SCREENSHOTS}/markdown-fixture.png`, fullPage: true })

  // Second shot framed on the parse-error fallback.
  await body.locator('.mermaid-error-note').scrollIntoViewIfNeeded()
  await page.screenshot({ path: `${SCREENSHOTS}/markdown-fixture-error-fallback.png` })
})
