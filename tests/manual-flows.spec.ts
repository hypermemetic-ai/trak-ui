// End-to-end flows for the nav-consolidation IA — the 9 acceptance journeys,
// each screenshotted against live trak. These intentionally overlap with the
// other suites: they assert the USER-VISIBLE outcome (what's on screen, what
// the crumb says), not just store state.

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots/manual-flows'
mkdirSync(SHOTS, { recursive: true })

const CRED_SINK_4 = '02d74d0e-69b2-4874-b89a-0b6e31a0b0e0'
const CRED_SINK_EPIC = 'bf00e417-5101-4618-963f-4ea52a784fa0'
const SPEC_REGISTRY_ID = 'f0ad0c28-f76e-441d-854a-648095fad08e'

async function login(page: Page): Promise<void> {
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 1500 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
}

async function waitStore(page: Page): Promise<void> {
  await page.waitForFunction(() => Boolean((window as any).__trakStore), {
    timeout: 15000,
  })
}

async function waitInboxLoaded(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const el = document.querySelector('.inbox-total')
      const n = parseInt(el?.textContent ?? '0', 10)
      return Number.isFinite(n) && n > 0
    },
    { timeout: 20000 },
  )
}

test('flow 1: fresh login lands on /inbox with the 456 badge', async ({ page }) => {
  await page.goto('/')
  // Must be a REAL login (fresh context has no token).
  await expect(page.getByPlaceholder(/username/i)).toBeVisible({ timeout: 10000 })
  await login(page)
  await expect(page.locator('.inbox-view')).toBeVisible({ timeout: 15000 })
  expect(new URL(page.url()).pathname).toBe('/inbox')
  await waitInboxLoaded(page)
  const badge = await page.locator('.shell-nav .tab-badge').innerText()
  console.log('[flow1] badge =', badge)
  expect(parseInt(badge, 10)).toBeGreaterThan(50)
  await page.screenshot({ path: `${SHOTS}/flow1-login-lands-inbox.png` })
})

test('flow 2: j/k/enter opens detail, esc closes', async ({ page }) => {
  await page.goto('/inbox')
  await login(page)
  await waitInboxLoaded(page)
  await page.keyboard.press('j')
  await page.keyboard.press('j')
  await page.keyboard.press('k')
  const cursorId = await page
    .locator('.inbox-row.is-cursor')
    .getAttribute('data-facet-id')
  await page.keyboard.press('Enter')
  await expect(page.locator('.detail-panel')).toBeVisible({ timeout: 10000 })
  expect(new URL(page.url()).searchParams.get('sel')).toBe(cursorId)
  await page.screenshot({ path: `${SHOTS}/flow2-keyboard-detail-open.png` })
  await page.keyboard.press('Escape')
  await expect(page.locator('.detail-panel')).not.toBeVisible({ timeout: 5000 })
  await page.screenshot({ path: `${SHOTS}/flow2-esc-closed.png` })
})

test('flow 3+4: open in Browse lands on /b/<id> with ancestry crumb; crumb click ascends', async ({
  page,
}) => {
  await page.goto('/inbox')
  await login(page)
  await waitInboxLoaded(page)
  await page.locator('.inbox-group-toggle').first().click()
  const row = page.locator('.inbox-row').first()
  const rowId = await row.getAttribute('data-facet-id')
  await row.locator('.inbox-open-browse').click()
  await page.waitForFunction(() => (window as any).__trakStore.dest() === 'browse', {
    timeout: 5000,
  })
  const url = new URL(page.url())
  expect(url.pathname.startsWith('/b/')).toBe(true)
  expect(url.searchParams.get('sel')).toBe(rowId)
  // Header crumb resolves with titles (>= 2 segments, none a raw uuid).
  await page.waitForFunction(
    () => {
      const crumbs = Array.from(
        document.querySelectorAll('.scope-header .breadcrumb .crumb'),
      ).map((c) => c.textContent ?? '')
      const uuidish = /^[0-9a-f]{8}-/
      return crumbs.length >= 2 && !crumbs.some((c) => uuidish.test(c))
    },
    null,
    { timeout: 15000 },
  )
  const crumbs = await page
    .locator('.scope-header .breadcrumb .crumb')
    .allInnerTexts()
  console.log('[flow3] crumb:', crumbs.join(' / '))
  await page.screenshot({ path: `${SHOTS}/flow3-open-in-browse.png` })

  // flow 4: clicking a crumb segment ascends.
  const before = crumbs.length
  await page.locator('.scope-header .breadcrumb .crumb').nth(before - 2).click()
  await page.waitForFunction(
    (n) => (window as any).__trakStore.scope().length === n - 1,
    before,
    { timeout: 10000 },
  )
  console.log(
    '[flow4] ascended to:',
    (await page.locator('.scope-header .breadcrumb .crumb').allInnerTexts()).join(' / '),
  )
  await page.screenshot({ path: `${SHOTS}/flow4-crumb-ascend.png` })
})

test('flow 5: an epic body is readable in Browse via single click', async ({ page }) => {
  await page.goto('/b')
  await login(page)
  await waitStore(page)
  await page.waitForSelector('.tree-view .tree-row', { timeout: 20000 })
  // The spec registry is a workspace root WITH children AND a markdown body —
  // exactly the previously-unreadable case. Single click on its outline row.
  const row = page.locator(`.tree-row[data-facet-id="${SPEC_REGISTRY_ID}"]`)
  await expect(row).toBeVisible({ timeout: 10000 })
  // Sanity: it is a container (has a chevron / child count).
  await expect(row.locator('.tree-count')).toBeVisible()
  await row.locator('.tree-title').click()
  await expect(page.locator('.detail-panel .markdown-body p').first()).toBeVisible({
    timeout: 10000,
  })
  // Still scoped at the workspace — click selected, did NOT drill.
  expect(new URL(page.url()).pathname).toBe('/b')
  await page.screenshot({ path: `${SHOTS}/flow5-epic-body-readable.png` })
})

test('flow 6: lens switch outline -> graph -> outline preserves scope + selection', async ({
  page,
}) => {
  await page.goto(`/b/${CRED_SINK_EPIC}?sel=${CRED_SINK_4}`)
  await login(page)
  await waitStore(page)
  await expect(page.locator('.detail-panel')).toBeVisible({ timeout: 15000 })
  await page.locator('.lens-menu').getByRole('button', { name: /^graph$/ }).click()
  await page.waitForSelector('.sigma-container canvas', { timeout: 15000 })
  await page.waitForFunction(() => Boolean((window as any).__sigma), { timeout: 10000 })
  await page.waitForTimeout(1000)
  await page.screenshot({ path: `${SHOTS}/flow6-graph-lens.png` })
  await page.locator('.lens-menu').getByRole('button', { name: /^outline$/ }).click()
  await page.waitForSelector('.tree-view', { timeout: 10000 })
  const state = await page.evaluate(() => {
    const s = (window as any).__trakStore
    return {
      sel: s.selected(),
      scope: s.scope().map((f: { rootId: string | null }) => f.rootId),
    }
  })
  expect(state.sel).toBe(CRED_SINK_4)
  expect(state.scope[state.scope.length - 1]).toBe(CRED_SINK_EPIC)
  await expect(page.locator('.detail-panel')).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/flow6-back-to-outline.png` })
})

test('flow 7: deps tab renders CRED-SINK-4 -> 1,2,3', async ({ page }) => {
  await page.goto(`/b/${CRED_SINK_EPIC}?sel=${CRED_SINK_4}`)
  await login(page)
  await expect(page.locator('.detail-panel')).toBeVisible({ timeout: 15000 })
  await page.locator('.detail-tab', { hasText: 'deps' }).click()
  await expect(page.locator('.deps-flow .flow-svg')).toBeVisible({ timeout: 20000 })
  const nodes = await page.locator('.deps-flow .flow-node').count()
  console.log('[flow7] flow nodes:', nodes)
  expect(nodes).toBeGreaterThanOrEqual(4)
  await page.screenshot({ path: `${SHOTS}/flow7-deps-tab.png` })
})

test('flow 8: legacy ?scope=&view=flow URL redirects sanely', async ({ page }) => {
  await page.goto(`/?scope=${CRED_SINK_EPIC}&view=flow&focal=${CRED_SINK_4}`)
  await login(page)
  await waitStore(page)
  const url = new URL(page.url())
  expect(url.pathname).toBe(`/b/${CRED_SINK_EPIC}`)
  expect(url.searchParams.get('sel')).toBe(CRED_SINK_4)
  await expect(page.locator('.detail-panel')).toBeVisible({ timeout: 15000 })
  console.log('[flow8] redirected to:', url.pathname + url.search)
  await page.screenshot({ path: `${SHOTS}/flow8-legacy-redirect.png` })
})

test('flow 9: deep-link /b/<uuid> cold-load builds the right crumb', async ({ page }) => {
  await page.goto(`/b/${CRED_SINK_EPIC}`)
  await login(page)
  await waitStore(page)
  // Crumb must resolve to titled segments: workspace / ... / CRED-SINK epic.
  await page.waitForFunction(
    () => {
      const crumbs = Array.from(
        document.querySelectorAll('.scope-header .breadcrumb .crumb'),
      ).map((c) => c.textContent ?? '')
      return crumbs.length >= 3 && crumbs.some((c) => c.includes('CRED-SINK'))
    },
    null,
    { timeout: 15000 },
  )
  const crumbs = await page
    .locator('.scope-header .breadcrumb .crumb')
    .allInnerTexts()
  console.log('[flow9] crumb:', crumbs.join(' / '))
  expect(crumbs[0]).toBe('workspace')
  expect(crumbs.some((c) => c.includes('PARITY'))).toBe(true)
  await page.screenshot({ path: `${SHOTS}/flow9-deep-link-crumb.png` })
})
