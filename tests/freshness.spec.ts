// Playwright journey for TE-15 — freshness: newly created facets appear
// without a hard refresh.
//
// DIAGNOSIS (encoded here as assertions): trak pushes NOTHING to other
// connected sessions on facet.create — an idle session does NOT see the new
// facet (no live channel exists; no subscribe/watch method in the API). The
// shipped fallback is per-root staleness refetch on expand/visit plus a
// manual per-root ↻ in the navigator — both exercised below with a
// throwaway smoke facet created over RPC from a SECOND connection
// (a separate browser context = a genuinely external WebSocket).
//
// Cleanup is absolute: the smoke facet is deleted in finally and the test
// verifies zero remnants server-side.
//
// Assumes vite on :3300 (playwright.config.ts) and trak live on :44107.

import { test, expect, type Page } from '@playwright/test'

async function boot(page: Page): Promise<void> {
  await page.goto('/')
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 2000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
  await page.waitForSelector('.dossier-title', { timeout: 30000 })
  // Wait for the Workload tree to be loaded (rootState ready).
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const s = (window as any).__trakStore
          return s ? (s.rootState() as string) : 'none'
        }),
      { timeout: 30000 },
    )
    .toBe('ready')
}

/** Create a facet over RPC on this page's OWN connection. */
async function rpcCreate(page: Page, title: string, parentId: string): Promise<string> {
  const id = await page.evaluate(
    async ({ title, parentId }) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const conn = (window as any).__trakConn
      let created: string | null = null
      for await (const ev of conn.facet.create(
        title,
        'TE-15 freshness smoke — safe to delete',
        parentId,
        null,
      )) {
        if (ev.type === 'facet_created') created = ev.facet.id
        if (ev.type === 'error') throw new Error(ev.message)
      }
      return created
    },
    { title, parentId },
  )
  expect(id, 'smoke facet created').toBeTruthy()
  return id!
}

async function rpcDelete(page: Page, id: string): Promise<void> {
  await page.evaluate(async (fid) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const conn = (window as any).__trakConn
    try {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _ev of conn.facet.delete(fid)) {
        // drain
      }
    } catch {
      // already gone is fine — zero remnants is what matters
    }
  }, id)
}

/** Server-side remnant check: grep for the unique smoke title. */
async function rpcGrepCount(page: Page, pattern: string): Promise<number> {
  return page.evaluate(async (pat) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const conn = (window as any).__trakConn
    let count = 0
    for await (const ev of conn.facet.grep(pat, null, null)) {
      if (ev.type === 'search_result') count++
    }
    return count
  }, pattern)
}

test('TE-15: a facet created over RPC under a loaded root surfaces via the staleness refetch and the per-root ↻ (no reload); deletions drop out too', async ({
  browser,
}) => {
  const SMOKE_TITLE = `TE15-SMOKE-${Date.now()} (delete me)`

  // Page A: the live session under observation.
  const ctxA = await browser.newContext({ viewport: { width: 1600, height: 1000 } })
  const pageA = await ctxA.newPage()
  pageA.on('pageerror', (err) => console.log('[A/error]', err.message))
  await boot(pageA)

  // Page B: the external agent — a separate context, its own WebSocket.
  const ctxB = await browser.newContext({ viewport: { width: 1600, height: 1000 } })
  const pageB = await ctxB.newPage()
  await boot(pageB)

  const workloadId = await pageA.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (window as any).__trakStore.rootId() as string
  })

  let smokeId: string | null = null
  try {
    // ── B creates the smoke facet under A's loaded Workload root ──────────
    smokeId = await rpcCreate(pageB, SMOKE_TITLE, workloadId)

    const navSection = pageA.locator(`.dossier-nav-root[data-root-id="${workloadId}"]`)
    const smokeItem = navSection.locator('.dossier-nav-item', { hasText: 'TE15-SMOKE' })

    // ── Diagnosis, asserted: NO live channel — the idle session never sees
    //    the creation on its own. (Wire watch 2026-06-11: zero frames pushed
    //    to other connections on facet.create/update/delete.) ──────────────
    await pageA.waitForTimeout(2500)
    await expect(smokeItem).toHaveCount(0)
    expect(
      await pageA.evaluate(
        (id) =>
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          !!(window as any).__trakStore.node(id),
        smokeId,
      ),
    ).toBe(false)

    // ── Fallback path 1: staleness refetch on navigator expand ────────────
    // Age the freshness clock (the TTL is 2 minutes — the test hook stands
    // in for waiting it out), then collapse + expand the Workload section.
    await pageA.evaluate((rid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(window as any).__trakStore.markRootStale(rid)
    }, workloadId)
    const chev = navSection.locator('.dossier-nav-chev')
    await chev.click() // collapse
    await chev.click() // expand → ensureRoot → stale → background refetch
    await expect(smokeItem).toBeVisible({ timeout: 30000 })

    // The union store inserted it for real — selectable, dossier-openable.
    await smokeItem.click()
    await expect(pageA.locator('.dossier-title')).toContainText('TE15-SMOKE')
    await pageA
      .getByRole('banner')
      .getByRole('button', { name: 'Workload', exact: true })
      .click()

    // ── B deletes the smoke; A's tree still shows it (no live channel) ────
    await rpcDelete(pageB, smokeId)
    const deletedId = smokeId
    smokeId = null
    await expect(smokeItem).toBeVisible() // still there: nothing was pushed

    // ── Fallback path 2: the manual per-root ↻ affordance ────────────────
    const refreshBtn = navSection.locator('.dossier-nav-refresh')
    await expect(refreshBtn).toBeVisible()
    await refreshBtn.click()
    await expect(smokeItem).toHaveCount(0, { timeout: 30000 })
    // ...and the union map dropped it (deletions drop out on refetch).
    expect(
      await pageA.evaluate(
        (id) =>
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          !!(window as any).__trakStore.node(id),
        deletedId,
      ),
    ).toBe(false)

    // ── Workload's eager-boot freshness did not regress ──────────────────
    // (the home tree is loaded and populated exactly as before)
    await expect(navSection.locator('.dossier-nav-item').first()).toBeVisible()
  } finally {
    if (smokeId) await rpcDelete(pageB, smokeId)
    // Zero remnants, verified server-side.
    expect(await rpcGrepCount(pageB, SMOKE_TITLE)).toBe(0)
    await ctxA.close()
    await ctxB.close()
  }
})
