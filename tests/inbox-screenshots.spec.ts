import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SCREENSHOTS = 'tests/screenshots'
mkdirSync(SCREENSHOTS, { recursive: true })

async function loginIfNeeded(page: Page): Promise<void> {
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 1000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
}

async function openInbox(page: Page): Promise<void> {
  await page.goto('/inbox')
  await loginIfNeeded(page)
  await expect(page.locator('.inbox-view')).toBeVisible({ timeout: 15000 })
  // Wait for the grep + ancestor resolution to land (the toolbar total
  // switches from 0 to the live queue size).
  await page.waitForFunction(
    () => {
      const el = document.querySelector('.inbox-total')
      const n = parseInt(el?.textContent ?? '0', 10)
      return Number.isFinite(n) && n > 0
    },
    { timeout: 20000 },
  )
}

test('inbox is the default landing and renders the live pending queue', async ({ page }) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))

  // Landing on "/" must canonicalize to /inbox — the inbox IS the home page.
  await page.goto('/')
  await loginIfNeeded(page)
  await expect(page.locator('.inbox-view')).toBeVisible({ timeout: 15000 })
  expect(new URL(page.url()).pathname).toBe('/inbox')

  await page.waitForFunction(
    () => {
      const el = document.querySelector('.inbox-total')
      const n = parseInt(el?.textContent ?? '0', 10)
      return Number.isFinite(n) && n > 0
    },
    { timeout: 20000 },
  )

  // Live instance has a substantial backlog; sanity-floor rather than an
  // exact count so the test survives queue churn.
  const totalText = await page.locator('.inbox-total').innerText()
  const total = parseInt(totalText, 10)
  console.log('[inbox] pending total:', total)
  expect(total).toBeGreaterThan(50)

  // Groups render with counts; their badge sum equals the toolbar total.
  const counts = await page.locator('.inbox-group-count').allInnerTexts()
  const sum = counts.reduce((n, t) => n + parseInt(t, 10), 0)
  expect(counts.length).toBeGreaterThan(1)
  expect(sum).toBe(total)

  // The shell nav carries the queue-size badge on the inbox entry.
  await expect(page.locator('.shell-nav .tab-badge')).toHaveText(String(total))

  await page.screenshot({ path: `${SCREENSHOTS}/inbox-groups.png` })

  // Expand the first group, click a row — the DETAIL PANEL opens (one
  // detail idiom everywhere; the inline accordion is gone) and renders
  // the body as markdown.
  await page.locator('.inbox-group-toggle').first().click()
  const firstRow = page.locator('.inbox-row-main').first()
  await expect(firstRow).toBeVisible()
  await firstRow.click()
  await expect(page.locator('.detail-panel')).toBeVisible({ timeout: 10000 })
  await expect(
    page.locator('.detail-panel .markdown-body, .detail-panel .meta'),
  ).not.toHaveCount(0)
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${SCREENSHOTS}/inbox-row-detail.png` })
})

test('keyboard: j/k moves the cursor, enter opens detail, esc closes', async ({ page }) => {
  await openInbox(page)

  // j from nowhere lands on the first row (auto-expanding its group).
  await page.keyboard.press('j')
  await expect(page.locator('.inbox-row.is-cursor')).toBeVisible({ timeout: 5000 })
  const firstId = await page
    .locator('.inbox-row.is-cursor')
    .getAttribute('data-facet-id')

  await page.keyboard.press('j')
  const secondId = await page
    .locator('.inbox-row.is-cursor')
    .getAttribute('data-facet-id')
  expect(secondId).not.toBe(firstId)

  await page.keyboard.press('k')
  const backId = await page
    .locator('.inbox-row.is-cursor')
    .getAttribute('data-facet-id')
  expect(backId).toBe(firstId)

  // enter opens the detail panel for the cursor row, sel lands in the URL.
  await page.keyboard.press('Enter')
  await expect(page.locator('.detail-panel')).toBeVisible({ timeout: 10000 })
  expect(new URL(page.url()).searchParams.get('sel')).toBe(firstId)
  await page.screenshot({ path: `${SCREENSHOTS}/inbox-keyboard-detail.png` })

  // esc closes it.
  await page.keyboard.press('Escape')
  await expect(page.locator('.detail-panel')).not.toBeVisible({ timeout: 5000 })
  expect(new URL(page.url()).searchParams.get('sel')).toBeNull()
})

test('rows and groups expose "open in Browse" with correct ancestry', async ({ page }) => {
  await openInbox(page)

  await page.locator('.inbox-group-toggle').first().click()
  const row = page.locator('.inbox-row').first()
  const rowId = await row.getAttribute('data-facet-id')
  await row.locator('.inbox-open-browse').click()

  // Lands on /b/<parent>?sel=<row> (or /b?sel=<row> for parentless rows).
  await page.waitForFunction(() => (window as any).__trakStore.dest() === 'browse', {
    timeout: 5000,
  })
  const url = new URL(page.url())
  expect(url.pathname.startsWith('/b')).toBe(true)
  expect(url.searchParams.get('sel')).toBe(rowId)
  await expect(page.locator('.detail-panel')).toBeVisible({ timeout: 10000 })
  // The ancestry crumb in the panel resolves to clickable segments.
  await expect(page.locator('.detail-panel .detail-crumb .crumb').first()).toHaveText(
    'workspace',
  )
  await page.screenshot({ path: `${SCREENSHOTS}/inbox-open-in-browse.png` })
})

test('filter bar narrows the queue', async ({ page }) => {
  await openInbox(page)
  const before = parseInt(await page.locator('.inbox-total').innerText(), 10)
  await page.locator('.inbox-filter-text').fill('zzz-no-such-facet-zzz')
  await expect(page.locator('.inbox-empty')).toBeVisible()
  await page.locator('.inbox-filter-text').fill('')
  await expect
    .poll(async () => (await page.locator('.inbox-group-count').count()))
    .toBeGreaterThan(1)
  expect(before).toBeGreaterThan(0)
})

// ─── approve-flow smoke (opt-in: writes to live trak) ──────────────────────
//
// Creates ONE throwaway facet (status=pending, parent=trak root), approves it
// through the real keyboard path (j-cursor + `a`), verifies status=ready over
// RPC, then deletes it. Gated behind RUN_APPROVAL_SMOKE=1 so routine
// `bun run test:visual` runs never write to the live instance.
const TRAK_ROOT = 'dcbc4bdf-331c-4b76-baa2-1bf815f5b373'
const SMOKE_TITLE = 'NAV-CONSOLIDATION-SMOKE — safe to delete'

test('keyboard `a` approves a throwaway facet pending → ready', async ({ page }) => {
  test.skip(process.env.RUN_APPROVAL_SMOKE !== '1', 'set RUN_APPROVAL_SMOKE=1 to run')

  const { PlexusRpcClient } = await import('../src/lib/trak/transport')
  const { createFacetClient } = await import('../src/lib/trak/facet/client')
  const { createIdentityClient } = await import('../src/lib/trak/identity/client')

  const url = 'ws://127.0.0.1:44107'
  const anon = new PlexusRpcClient({ backend: 'trak', url })
  let token: string | null = null
  for await (const ev of createIdentityClient(anon).login('test123', 'ben')) {
    if (ev.type === 'login_success') token = ev.accessToken
  }
  anon.disconnect()
  expect(token).toBeTruthy()

  const rpc = new PlexusRpcClient({ backend: 'trak', url, authToken: token! })
  const facet = createFacetClient(rpc)

  // 1. Create the smoke facet.
  let smokeId: string | null = null
  for await (const ev of facet.create(SMOKE_TITLE, 'smoke body', TRAK_ROOT, 'pending')) {
    if (ev.type === 'facet_created') smokeId = ev.facet.id
  }
  expect(smokeId).toBeTruthy()
  console.log('[smoke] created', smokeId)

  try {
    // 2. Approve it through the real keyboard path.
    await openInbox(page)
    const totalBefore = parseInt(await page.locator('.inbox-total').innerText(), 10)
    await page.locator('.inbox-filter-text').fill('NAV-CONSOLIDATION-SMOKE')
    // The filter narrows to a single group (the trak root).
    await expect(page.locator('.inbox-group')).toHaveCount(1, { timeout: 10000 })
    // Blur the filter input so keys reach the page-level handler, then
    // drive the cursor onto the (only) row and hit `a`.
    await page.locator('.inbox-filter-text').blur()
    await page.keyboard.press('j')
    const row = page.locator(`.inbox-row[data-facet-id="${smokeId}"]`)
    await expect(row).toHaveClass(/is-cursor/, { timeout: 10000 })
    await page.screenshot({ path: `${SCREENSHOTS}/inbox-smoke-before.png` })
    await page.keyboard.press('a')
    await expect(row.locator('.badge-ready')).toBeVisible({ timeout: 10000 })
    await page.screenshot({ path: `${SCREENSHOTS}/inbox-smoke-approved.png` })

    // 3. Verify over RPC that the status really flipped.
    await expect
      .poll(
        async () => {
          for await (const ev of facet.get(smokeId!)) {
            if (ev.type === 'facet_detail') return ev.facet.status
          }
          return null
        },
        { timeout: 10000 },
      )
      .toBe('ready')
    console.log('[smoke] verified status=ready')

    // 4. Pending count must be back to its pre-smoke value after refresh.
    await page.locator('.inbox-filter-text').fill('')
    await page.locator('.inbox-refresh').click()
    await expect
      .poll(
        async () => parseInt(await page.locator('.inbox-total').innerText(), 10),
        { timeout: 20000 },
      )
      .toBe(totalBefore - 1) // the smoke facet itself left the queue
    console.log('[smoke] pending count back to baseline')
  } finally {
    // 5. Delete the throwaway facet regardless of outcome.
    for await (const ev of facet.delete(smokeId!)) {
      if (ev.type === 'facet_deleted') console.log('[smoke] deleted', ev.id)
    }
    rpc.disconnect()
  }
})
