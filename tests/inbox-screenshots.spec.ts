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
  await page.goto('/?view=inbox')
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

test('inbox renders the live pending queue grouped by epic', async ({ page }) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
  await openInbox(page)

  // Live instance has a substantial backlog; sanity-floor rather than an
  // exact count so the test survives queue churn.
  const totalText = await page.locator('.inbox-total').innerText()
  const total = parseInt(totalText, 10)
  console.log('[inbox] pending total:', total)
  expect(total).toBeGreaterThan(50)

  // Groups render with counts; their badge sum equals the toolbar total.
  const counts = await page
    .locator('.inbox-group-count')
    .allInnerTexts()
  const sum = counts.reduce((n, t) => n + parseInt(t, 10), 0)
  expect(counts.length).toBeGreaterThan(1)
  expect(sum).toBe(total)

  // The nav affordance carries the queue-size badge.
  await expect(page.locator('.view-tab .tab-badge')).toHaveText(String(total))

  await page.screenshot({ path: `${SCREENSHOTS}/inbox-groups.png` })

  // Expand the first group, then a row body — markdown must render.
  await page.locator('.inbox-group-toggle').first().click()
  const firstRow = page.locator('.inbox-row-main').first()
  await expect(firstRow).toBeVisible()
  await firstRow.click()
  await expect(page.locator('.inbox-row-body .markdown-body')).toBeVisible({
    timeout: 10000,
  })
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${SCREENSHOTS}/inbox-row-expanded.png` })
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
// through the real UI button, verifies status=ready over RPC, then deletes
// it. Gated behind RUN_APPROVAL_SMOKE=1 so routine `bun run test:visual`
// runs never write to the live instance.
const TRAK_ROOT = 'dcbc4bdf-331c-4b76-baa2-1bf815f5b373'
const SMOKE_TITLE = 'APPROVAL-INBOX-SMOKE — safe to delete'

test('approve flow flips a throwaway facet pending → ready', async ({ page }) => {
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
    // 2. Approve it through the real UI.
    await openInbox(page)
    await page.locator('.inbox-filter-text').fill('APPROVAL-INBOX-SMOKE')
    // The filter narrows to a single group (the trak root); expand it.
    await expect(page.locator('.inbox-group')).toHaveCount(1, { timeout: 10000 })
    await page.locator('.inbox-group-toggle').first().click()
    const row = page.locator(`.inbox-row[data-facet-id="${smokeId}"]`)
    await expect(row).toBeVisible({ timeout: 10000 })
    await page.screenshot({ path: `${SCREENSHOTS}/inbox-smoke-before.png` })
    await row.locator('.inbox-approve').click()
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
  } finally {
    // 4. Delete the throwaway facet regardless of outcome.
    for await (const ev of facet.delete(smokeId!)) {
      if (ev.type === 'facet_deleted') console.log('[smoke] deleted', ev.id)
    }
    rpc.disconnect()
  }
})
