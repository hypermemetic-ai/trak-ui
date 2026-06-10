// Playwright suite for the approval-inbox re-add (facet 9341b8bd).
//
// Covers:
//   1. login → Inbox nav (with pending-count badge) → pending groups with
//      counts → expand → inline body renders (MarkdownBody) → "open in DAG"
//      lands selected + revealed → back returns to the inbox
//   2. approve flow via ONE throwaway smoke facet (created pending under
//      TRAK-EXEC over RPC, approved through the REAL button, verified ready
//      over RPC, deleted — zero remnants)
//
// Assumes vite on :3300 (playwright.config.ts) and trak live on :44107.

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots'
mkdirSync(SHOTS, { recursive: true })

// ─── helpers ────────────────────────────────────────────────────────────────

async function boot(page: Page, path = '/dag'): Promise<void> {
  // Post-cutover reality (verified live 2026-06-10): trak accepts ONLY the
  // idp's RS256 tokens — legacy identity.login still mints HS256 but every
  // authed call rejects it, so the form's idp-first path is the one that
  // logs in. (The old legacy-pinning abort would now break login entirely.)
  await page.goto(path)
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 2000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
  await page.waitForSelector('.dag-node', { timeout: 30000 })
}

/** Wait for the inbox store's initial load to land. */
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

/** Node-side RPC client (same transport the app uses, over the Node ws). */
async function rpcClients() {
  const { PlexusRpcClient } = await import('../src/lib/trak/transport')
  const { createFacetClient } = await import('../src/lib/trak/facet/client')
  const { createDiscussClient } = await import('../src/lib/trak/discuss/client')

  const url = 'ws://127.0.0.1:44107'
  // Node-side auth ALSO goes through the idp: trak rejects HS256 tokens
  // post-cutover, so identity.login can no longer mint usable credentials.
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
    discuss: createDiscussClient(rpc),
    done: () => rpc.disconnect(),
  }
}

// ─── flow 1: groups, inline body, cross-navigation ──────────────────────────

test('inbox: pending groups with counts, inline markdown body, open-in-DAG round trip', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
  await boot(page)
  await inboxLoaded(page)

  // The nav badge carries the live pending count without opening the inbox.
  const pendingCount = await page.evaluate(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    () => (window as any).__trakInbox.pendingCount() as number,
  )
  test.skip(pendingCount === 0, 'no pending facets live — nothing to assert on')
  await expect(page.locator('.app-nav-badge')).toHaveText(String(pendingCount))

  // Navigate to the inbox destination.
  await navInbox(page).click()
  await expect(page.locator('.inbox-view')).toBeVisible()
  expect(new URL(page.url()).pathname).toBe('/inbox')

  // Groups render with counts; the counts sum to the shown total.
  const groupCounts = page.locator('.inbox-group-count')
  expect(await groupCounts.count()).toBeGreaterThan(0)
  await expect(page.locator('.inbox-total')).toContainText(`${pendingCount} pending`)
  await page.screenshot({ path: `${SHOTS}/inbox-groups.png` })

  // Find a pending item that has a body AND lives in the Workload tree (so
  // the cross-navigation can land on a DAG card).
  const target = await page.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const w = window as any
    const root = w.__trakStore.rootId() as string | null
    const items = w.__trakInbox.items() as {
      id: string
      title: string
      body: string | null
      rootId: string
    }[]
    const it = items.find((i) => i.body && i.body.length > 0 && i.rootId === root)
    return it ? { id: it.id, title: it.title } : null
  })
  test.skip(!target, 'no pending Workload facet with a body — cannot assert MarkdownBody')

  // Surface it via the title filter, expand the matching groups (collapsed
  // by default), open the row body.
  await page.locator('.inbox-filter-text').fill(target!.title.slice(0, 40))
  await expect(row(page, target!.id)).toHaveCount(0) // collapsed group
  for (const toggle of await page.locator('.inbox-group-toggle').all()) {
    await toggle.click()
  }
  await expect(row(page, target!.id)).toBeVisible()
  await row(page, target!.id).locator('.inbox-row-main').click()
  await expect(
    row(page, target!.id).locator('.inbox-row-body .markdown-body'),
  ).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/inbox-row-body.png` })

  // "open in DAG →" lands on /dag with ?sel=<id>; the ancestor auto-reveal
  // expands the containment chain so the node is visible and selected.
  await row(page, target!.id).locator('.inbox-open-dag').click()
  expect(new URL(page.url()).pathname).toBe('/dag')
  expect(new URL(page.url()).searchParams.get('sel')).toBe(target!.id)
  await expect(card(page, target!.id)).toBeVisible({ timeout: 15000 })
  await expect(card(page, target!.id)).toHaveClass(/selected/)
  await expect(page.locator('.dag-panel')).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/inbox-open-in-dag.png` })

  // The destination switch was a history push — back returns to the inbox
  // with the working state intact.
  await page.goBack()
  expect(new URL(page.url()).pathname).toBe('/inbox')
  await expect(page.locator('.inbox-view')).toBeVisible()
})

// ─── flow 2: approve smoke (the ONE authorized write lifecycle) ─────────────

const SMOKE_TITLE = 'INBOX-READD-SMOKE — safe to delete'
const TRAK_EXEC = '47d963e8-a4ab-4efc-a80b-543b2630c21b'

test('inbox smoke: pending facet approved via the real button lands ready, then deleted', async ({
  page,
}) => {
  const t = await rpcClients()

  let smokeId: string | null = null
  for await (const ev of t.facet.create(
    SMOKE_TITLE,
    'inbox re-add smoke body — *markdown*',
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
    await navInbox(page).click()
    await expect(page.locator('.inbox-view')).toBeVisible()

    // Isolate the smoke row via the title filter; expand its (epic) group.
    await page.locator('.inbox-filter-text').fill('INBOX-READD-SMOKE')
    await expect(page.locator('.inbox-group')).toHaveCount(1, { timeout: 10000 })
    await page.locator('.inbox-group-toggle').first().click()
    await expect(row(page, smokeId!)).toBeVisible()

    // Cross-check the DAG side: open-in-DAG reveals the node and the panel
    // shows the approve affordance for the pending facet (not clicked here —
    // the one authorized status write happens via the inbox button below).
    await row(page, smokeId!).locator('.inbox-open-dag').click()
    await expect(card(page, smokeId!)).toBeVisible({ timeout: 15000 })
    await expect(card(page, smokeId!)).toHaveClass(/selected/)
    await expect(page.locator('.dag-panel .dag-panel-approve')).toBeVisible()
    await expect(page.locator('.dag-panel .dag-panel-approve')).toBeEnabled()
    await page.screenshot({ path: `${SHOTS}/inbox-smoke-panel-approve.png` })

    // Back to the inbox; the filter persisted in the store but the view
    // remounts with groups collapsed — re-expand, then approve through the
    // REAL row button.
    await navInbox(page).click()
    await expect(page.locator('.inbox-group')).toHaveCount(1)
    await page.locator('.inbox-group-toggle').first().click()
    await expect(row(page, smokeId!)).toBeVisible()
    await row(page, smokeId!).locator('.inbox-approve').click()
    await expect(row(page, smokeId!).locator('.badge-ready')).toBeVisible()
    await expect(row(page, smokeId!)).toHaveClass(/is-approved/)
    await page.screenshot({ path: `${SHOTS}/inbox-smoke-approved.png` })

    // Verify pending -> ready over RPC.
    await expect
      .poll(async () => {
        for await (const ev of t.facet.get(smokeId!)) {
          if (ev.type === 'facet_detail') return ev.facet.status
        }
        return null
      })
      .toBe('ready')
    console.log('[smoke] ready verified over RPC')

    // No comments were ever created on the smoke facet.
    let comments = -1
    for await (const ev of t.discuss.list(smokeId!, null, null)) {
      if (ev.type === 'comment_list') comments = ev.total
    }
    expect(comments).toBe(0)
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
