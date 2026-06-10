import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SCREENSHOTS = 'tests/screenshots'
mkdirSync(SCREENSHOTS, { recursive: true })

// "Plexus — spec registry" — a real markdown body (paragraphs, legend text).
const SPEC_REGISTRY_ID = 'f0ad0c28-f76e-441d-854a-648095fad08e'
// "spec-feat-param-schemas" — a real table-heavy body (coverage frontier).
const SPEC_FEAT_ID = '2adb8ed5-a695-40d8-bd34-0a24a604f34c'

async function loginIfNeeded(page: Page): Promise<void> {
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 1000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
}

test('detail panel renders a real facet body as markdown', async ({ page }) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))

  await page.goto('/b')
  await loginIfNeeded(page)
  await page.waitForFunction(() => Boolean((window as any).__trakStore), {
    timeout: 15000,
  })

  // Open the spec-registry facet directly via the store — selection is the
  // one detail idiom everywhere now (?sel= in the URL).
  await page.evaluate((id) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const store = (window as any).__trakStore
    if (!store?.setSelected) throw new Error('window.__trakStore not ready')
    store.setSelected(id)
  }, SPEC_REGISTRY_ID)

  const panel = page.locator('.detail-panel')
  await expect(panel.locator('.markdown-body')).toBeVisible({ timeout: 10000 })
  // The registry body is prose-heavy — paragraphs must come out as <p>.
  await expect(panel.locator('.markdown-body p').first()).toBeVisible()
  // Selection is deep-linkable.
  expect(new URL(page.url()).searchParams.get('sel')).toBe(SPEC_REGISTRY_ID)
  await page.waitForTimeout(500)
  await page.screenshot({ path: `${SCREENSHOTS}/markdown-spec-registry.png` })

  // Switch to the table-heavy coverage-frontier facet — GFM tables must
  // render as <table>, not as raw pipe rows.
  await page.evaluate((id) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(window as any).__trakStore.setSelected(id)
  }, SPEC_FEAT_ID)
  await expect(panel.locator('h2')).toContainText('spec-feat-param-schemas', {
    timeout: 10000,
  })
  await expect(panel.locator('.markdown-body table').first()).toBeVisible()
  await expect(panel.locator('.markdown-body th').first()).toContainText('Stage')
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${SCREENSHOTS}/markdown-spec-feat-table.png` })
})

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
