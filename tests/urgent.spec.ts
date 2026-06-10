// Playwright suite for urgent promotion (TE-5, facet 24f58239).
//
// One throwaway smoke facet drives the full lifecycle:
//   create pending (RPC) → mark urgent via the REAL inbox row toggle → the
//   row jumps to the pinned URGENT section without reload + the nav badge
//   grows an urgent suffix → priority=urgent verified over RPC → the DAG
//   card shows the urgent marker → clear via the DAG panel toggle → the row
//   returns to its group, marker and badge suffix gone, clear verified over
//   RPC → facet deleted (cleanup runs even on failure).
//
// Assumes vite on :3300 (playwright.config.ts) and trak live on :44107.

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots'
mkdirSync(SHOTS, { recursive: true })

// ─── helpers (same conventions as inbox.spec.ts) ────────────────────────────

async function boot(page: Page, path = '/dag'): Promise<void> {
  await page.goto(path)
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 2000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
  await page.waitForSelector('.dag-node', { timeout: 30000 })
}

async function inboxLoaded(page: Page): Promise<void> {
  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const inbox = (window as any).__trakInbox
          return inbox && !inbox.loading() && inbox.items().length >= 0
        }),
      { timeout: 30000 },
    )
    .toBe(true)
}

const navInbox = (page: Page) => page.locator('.app-nav-link', { hasText: 'Inbox' })
const card = (page: Page, id: string) => page.locator(`.dag-node[data-node-id="${id}"]`)
const row = (page: Page, id: string) => page.locator(`.inbox-row[data-facet-id="${id}"]`)

const urgentCountInPage = (page: Page): Promise<number> =>
  page.evaluate(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    () => (window as any).__trakInbox.urgentCount() as number,
  )

/** Node-side RPC client (same transport the app uses, over the Node ws). */
async function rpcClients() {
  const { PlexusRpcClient } = await import('../src/lib/trak/transport')
  const { createFacetClient } = await import('../src/lib/trak/facet/client')

  const url = 'ws://127.0.0.1:44107'
  const res = await fetch('http://127.0.0.1:4461/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      username: 'ben',
      password: 'test123',
      audience: 'plexus:trak',
    }),
  })
  if (!res.ok) throw new Error(`idp token grant failed: HTTP ${res.status}`)
  const token = ((await res.json()) as { access_token?: string }).access_token
  if (!token) throw new Error('idp grant returned no access_token')

  const rpc = new PlexusRpcClient({ backend: 'trak', url, authToken: token })
  return {
    rpc,
    facet: createFacetClient(rpc),
    done: () => rpc.disconnect(),
  }
}

// ─── the smoke lifecycle ─────────────────────────────────────────────────────

const SMOKE_TITLE = 'TE5-URGENT-SMOKE — safe to delete'
const TRAK_EXEC = '47d963e8-a4ab-4efc-a80b-543b2630c21b'

test('urgent smoke: inbox promote → pinned section + badge → DAG marker → panel clear → back to its group', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
  const t = await rpcClients()

  let smokeId: string | null = null
  for await (const ev of t.facet.create(
    SMOKE_TITLE,
    'TE-5 urgent-promotion smoke body',
    TRAK_EXEC,
    'pending',
  )) {
    if (ev.type === 'facet_created') smokeId = ev.facet.id
  }
  expect(smokeId).toBeTruthy()
  console.log('[smoke] created', smokeId, 'under TRAK-EXEC')

  try {
    await boot(page)
    await inboxLoaded(page) // initial load happens post-create: smoke included
    const urgentBefore = await urgentCountInPage(page)

    // Isolate the smoke row via the title filter; expand its (epic) group.
    await navInbox(page).click()
    await expect(page.locator('.inbox-view')).toBeVisible()
    await page.locator('.inbox-filter-text').fill('TE5-URGENT-SMOKE')
    await expect(page.locator('.inbox-group')).toHaveCount(1, { timeout: 10000 })
    await page.locator('.inbox-group-toggle').first().click()
    await expect(row(page, smokeId!)).toBeVisible()
    // Not urgent yet: no pinned section for this filter, row in its group.
    await expect(page.locator('.inbox-urgent-section')).toHaveCount(0)

    // Promote via the REAL row toggle — the row jumps to the pinned URGENT
    // section without reload.
    await row(page, smokeId!).locator('.inbox-urgent-toggle').click()
    await expect(
      page.locator(`.inbox-urgent-section .inbox-row[data-facet-id="${smokeId}"]`),
    ).toBeVisible()
    await expect(row(page, smokeId!)).toHaveClass(/is-urgent/)
    // The section is pinned at the very top of the list.
    await expect(page.locator('.inbox-groups > section').first()).toHaveClass(
      /inbox-urgent-section/,
    )
    await page.screenshot({ path: `${SHOTS}/urgent-pinned-section.png` })

    // Badge: live urgent count, rendered as the "· N urgent" suffix.
    await expect.poll(() => urgentCountInPage(page)).toBe(urgentBefore + 1)
    await expect(page.locator('.app-nav-urgent-badge')).toHaveText(
      `· ${urgentBefore + 1} urgent`,
    )

    // RPC-verify priority=urgent.
    await expect
      .poll(async () => {
        for await (const ev of t.facet.get(smokeId!)) {
          if (ev.type === 'facet_detail') return ev.facet.meta?.priority ?? null
        }
        return null
      })
      .toBe('urgent')
    console.log('[smoke] priority=urgent verified over RPC')

    // DAG visibility: the card carries the urgent marker; the panel's
    // urgent switch is on, beside the machine-request switch.
    await row(page, smokeId!).locator('.inbox-open-dag').click()
    await expect(card(page, smokeId!)).toBeVisible({ timeout: 15000 })
    await expect(card(page, smokeId!)).toHaveClass(/urgent/)
    await expect(card(page, smokeId!).locator('.dag-urgent')).toBeVisible()
    await expect(page.locator('.dag-panel .dag-urgent-row input')).toBeChecked()
    await page.screenshot({ path: `${SHOTS}/urgent-dag-marker.png` })

    // Clear from the DAG panel toggle.
    await page.locator('.dag-panel .dag-urgent-row input').click()
    await expect(page.locator('.dag-panel .dag-urgent-row input')).not.toBeChecked()
    await expect(card(page, smokeId!).locator('.dag-urgent')).toHaveCount(0)

    // RPC-verify the clear ("" or absent both read as no priority).
    await expect
      .poll(async () => {
        for await (const ev of t.facet.get(smokeId!)) {
          if (ev.type === 'facet_detail') return ev.facet.meta?.priority || 'cleared'
        }
        return null
      })
      .toBe('cleared')
    console.log('[smoke] priority cleared verified over RPC')

    // Badge suffix reflects the drop live.
    await expect.poll(() => urgentCountInPage(page)).toBe(urgentBefore)

    // Back in the inbox the row sits in its group again — no pinned section
    // for this filter (unless other live urgent facets match it, which the
    // smoke title filter rules out).
    await navInbox(page).click()
    await expect(page.locator('.inbox-group')).toHaveCount(1)
    await page.locator('.inbox-group-toggle').first().click()
    await expect(row(page, smokeId!)).toBeVisible()
    await expect(row(page, smokeId!)).not.toHaveClass(/is-urgent/)
    await expect(page.locator('.inbox-urgent-section')).toHaveCount(0)
    await page.screenshot({ path: `${SHOTS}/urgent-cleared-back-in-group.png` })
  } finally {
    // Delete the throwaway facet regardless of outcome, then prove zero
    // remnants: the id no longer resolves.
    if (smokeId) {
      for await (const ev of t.facet.delete(smokeId)) {
        if (ev.type === 'facet_deleted') console.log('[smoke] deleted', ev.id)
      }
      let gone = true
      for await (const ev of t.facet.get(smokeId)) {
        if (ev.type === 'facet_detail') gone = false
      }
      console.log('[smoke] zero remnants:', gone)
      if (!gone) throw new Error('smoke facet still resolves after delete')
    }
    t.done()
  }
})
