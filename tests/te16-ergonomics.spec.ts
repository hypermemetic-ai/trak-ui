// Playwright journey for TE-16 — DAG ergonomics: tall over wide, additive
// hover (never decolor), filters that can HIDE (with elided edges), and
// ready/blocked lenses (Linear-style views).
//
// Mutations ride on ONE throwaway smoke subtree under the Workload root
// (the dossier.spec pattern), deleted in `finally` with zero-remnants
// proof:
//
//   SMOKE (pending)
//   ├── A (done)      ← H depends_on A
//   ├── H (active)    ← B depends_on H   (the hidden-middle for elision)
//   ├── B (pending)   → blocked (H is open)
//   └── D (pending)   → ready (no deps)
//
// Read-only assertions (tall pipeline) run against the live PLEXUS-FLOW
// facet — the page the user reported.
//
// Assumes vite on :3300 (playwright.config.ts) and trak live on :44107.

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots'
mkdirSync(SHOTS, { recursive: true })

const FLOW_ID = '06f133d7-3aa8-4432-8b0c-aa6f76d7e518'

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

/** Wait until the smoke cohort's dependency edges are in the store (the
 *  blocked/ready lenses derive from them). */
async function edgesLanded(page: Page, fromId: string): Promise<void> {
  await expect
    .poll(
      async () =>
        page.evaluate(
          (fid) =>
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            ((window as any).__trakStore.edges() as { fromId: string }[]).some(
              (e) => e.fromId === fid,
            ),
          fromId,
        ),
      { timeout: 30000 },
    )
    .toBe(true)
}

const dagNodes = (page: Page) => page.locator('.dossier-dag [data-dag-node]')
const dagNode = (page: Page, id: string) =>
  page.locator(`.dossier-dag [data-dag-node="${id}"]`)

async function svgSize(page: Page): Promise<{ w: number; h: number }> {
  const svg = page.locator('svg.dossier-dag')
  return {
    w: Number(await svg.getAttribute('width')),
    h: Number(await svg.getAttribute('height')),
  }
}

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
  return { rpc, facet: createFacetClient(rpc), done: () => rpc.disconnect() }
}

// ─── read-only: tall over wide ───────────────────────────────────────────────

test('TE-16 tall over wide: PLEXUS-FLOW reads as a tall pipeline; the Workload All view packs inside the tight budget', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
  await boot(page, `/f/${FLOW_ID}`)
  const title = await page.locator('.dossier-title').textContent()
  test.skip(!(title ?? '').includes('PLEXUS-FLOW'), 'PLEXUS-FLOW not on this server')

  // The 19-edge pipeline is DEEP, not LONG. (Wait for the edges — the
  // pre-edge layout is a loose grid; the ranked pipeline needs the links.)
  await expect(dagNodes(page)).toHaveCount(17, { timeout: 30000 })
  await expect(
    page.locator('.dossier-dag .dossier-edge[data-edge-kind="depends_on"]'),
  ).toHaveCount(19, { timeout: 30000 })
  const flow = await svgSize(page)
  expect(flow.h, 'PLEXUS-FLOW: height > width').toBeGreaterThan(flow.w)
  await page.locator('#dossier-sec-dag').scrollIntoViewIfNeeded()
  await page.screenshot({ path: `${SHOTS}/te16-flow-tall.png` })

  // Workload home, All depth: the packer's tightened budgets hold.
  await boot(page, '/')
  await page.locator('.dossier-depth-toggle [data-depth="all"]').click()
  const deep = page.locator('svg.dossier-dag')
  await expect(deep).toBeVisible({ timeout: 30000 })
  const w = Number(await deep.getAttribute('width'))
  const h = Number(await deep.getAttribute('height'))
  expect(w, 'All view width stays inside the tall budget').toBeLessThanOrEqual(800)
  expect(h, 'All view renders taller than wide').toBeGreaterThan(w)
  await page.locator('#dossier-sec-dag').scrollIntoViewIfNeeded()
  await page.screenshot({ path: `${SHOTS}/te16-workload-all-tall.png` })
})

// ─── the smoke journey: hover, hide, lenses ─────────────────────────────────

test('TE-16: additive hover, hide-mode with elided edges, ready/blocked lenses, session persistence', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
  const t = await rpcClients()

  // Discover the Workload root (same contract as the app).
  let workloadRoot: string | null = null
  for await (const ev of t.facet.grep('^Workload', null, null)) {
    if (ev.type === 'search_result') {
      const f = ev.facet
      const tags = (f.meta?.tags ?? []) as string[]
      if (!f.parentId && tags.includes('workload') && tags.includes('root')) {
        workloadRoot = f.id
        break
      }
    }
  }
  test.skip(!workloadRoot, 'no Workload root')

  const create = async (title: string, parent: string, status: string): Promise<string> => {
    let id: string | null = null
    for await (const ev of t.facet.create(title, null, parent, status)) {
      if (ev.type === 'facet_created') id = ev.facet.id
    }
    if (!id) throw new Error(`facet.create yielded no id for ${title}`)
    return id
  }

  let smoke: string | null = null
  let a: string | null = null
  let h: string | null = null
  let b: string | null = null
  let d: string | null = null
  try {
    smoke = await create('TE16-ERGO-SMOKE — safe to delete', workloadRoot!, 'pending')
    a = await create('TE16-A — safe to delete', smoke, 'done')
    h = await create('TE16-H — safe to delete', smoke, 'active')
    b = await create('TE16-B — safe to delete', smoke, 'pending')
    d = await create('TE16-D — safe to delete', smoke, 'pending')
    for await (const ev of t.facet.link(h, 'depends_on', a)) {
      if (ev.type === 'error') throw new Error(`link failed: ${ev.message}`)
    }
    for await (const ev of t.facet.link(b, 'depends_on', h)) {
      if (ev.type === 'error') throw new Error(`link failed: ${ev.message}`)
    }
    console.log('[smoke] created', smoke, { a, h, b, d })

    await boot(page, `/f/${smoke}`)
    await expect(page.locator('.dossier-title')).toContainText('TE16-ERGO-SMOKE')
    await expect(dagNodes(page)).toHaveCount(4, { timeout: 30000 })
    await edgesLanded(page, b!)

    // ── 1. additive hover: NOTHING decolors ────────────────────────────────
    await dagNode(page, h!).hover()
    await expect(page.locator('svg.dossier-dag')).toHaveClass(/hovering/)
    // The hovered node's neighborhood gains the highlight…
    await expect(dagNode(page, h!)).toHaveClass(/\bhl\b/)
    await expect(dagNode(page, a!)).toHaveClass(/\bhl\b/) // neighbor
    // …and the UNRELATED node keeps FULL opacity and full status color.
    const dOpacity = await dagNode(page, d!).evaluate((el) => getComputedStyle(el).opacity)
    expect(dOpacity, 'unrelated node never dims on hover').toBe('1')
    const dEdgeOpacity = await page
      .locator(`.dossier-dag .dossier-edge[data-edge-from="${b}"]`)
      .evaluate((el) => getComputedStyle(el).opacity)
    expect(Number(dEdgeOpacity), 'edges keep resting opacity').toBeGreaterThanOrEqual(0.99)
    await page.locator('#dossier-sec-dag').scrollIntoViewIfNeeded()
    await page.screenshot({ path: `${SHOTS}/te16-hover-additive.png` })
    await page.mouse.move(0, 0)

    // ── 2. status filter × hide-mode: shrink + elided edge ─────────────────
    // Fade first (the default): filtering OUT the active group dims H.
    await page.locator('.dossier-filter-chip[data-group="active"]').click()
    await expect(dagNode(page, h!)).toHaveClass(/\bdimmed\b/)
    await expect(dagNodes(page)).toHaveCount(4)
    const fadeSize = await svgSize(page)

    // Hide: H leaves the layout, the DAG shrinks, B→A elides (dashed).
    await page.locator('.filter-mode-toggle [data-filter-mode="hide"]').click()
    await expect(dagNodes(page)).toHaveCount(3)
    await expect(dagNode(page, h!)).toHaveCount(0)
    const hideSize = await svgSize(page)
    expect(
      hideSize.w * hideSize.h,
      'hide-mode re-lays-out SMALLER',
    ).toBeLessThan(fadeSize.w * fadeSize.h)
    const elided = page.locator(
      `.dossier-dag [data-edge-elided="true"][data-edge-from="${b}"][data-edge-to="${a}"]`,
    )
    await expect(elided, 'B→A renders as a dashed elided edge').toHaveCount(1)
    await page.locator('#dossier-sec-dag').scrollIntoViewIfNeeded()
    await page.screenshot({ path: `${SHOTS}/te16-hide-elided.png` })

    // Restore the status filter (clicking the only-off group re-arms all).
    await page.locator('.dossier-filter-chip[data-group="active"]').click()
    await expect(dagNodes(page)).toHaveCount(4)

    // ── 3. ready lens (hide mode still on): exactly the frontier ──────────
    await page.locator('.dossier-filters .lens-chip[data-lens="ready"]').click()
    await expect(dagNodes(page)).toHaveCount(2) // H (deps done) + D (no deps)
    await expect(dagNode(page, h!)).toHaveCount(1)
    await expect(dagNode(page, d!)).toHaveCount(1)
    await expect(dagNode(page, a!)).toHaveCount(0) // done — not open work
    await expect(dagNode(page, b!)).toHaveCount(0) // blocked
    await page.screenshot({ path: `${SHOTS}/te16-ready-lens-dossier.png` })

    // Blocked lens: exactly the waiting work.
    await page.locator('.dossier-filters .lens-chip[data-lens="blocked"]').click()
    await expect(dagNodes(page)).toHaveCount(1)
    await expect(dagNode(page, b!)).toHaveCount(1)

    // ── 4. the canvas follows the same lens (shared, hide prunes its tree) ─
    await page.locator('.dossier-filters .lens-chip[data-lens="ready"]').click() // back to ready
    await page.locator('.app-nav .app-nav-link', { hasText: 'DAG' }).click()
    await expect(page.locator('.dag-scope')).toBeVisible()
    await expect(
      page.locator('.dag-lens-row .lens-chip[data-lens="ready"]'),
    ).toHaveClass(/\bon\b/) // the choice traveled
    await page.evaluate((id) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(window as any).__trakStore.expand(id)
    }, smoke!)
    await expect(page.locator(`[data-node-id="${h}"]`)).toBeVisible({ timeout: 15000 })
    await expect(page.locator(`[data-node-id="${d}"]`)).toBeVisible()
    await expect(page.locator(`[data-node-id="${a}"]`)).toHaveCount(0)
    await expect(page.locator(`[data-node-id="${b}"]`)).toHaveCount(0)
    await page.screenshot({ path: `${SHOTS}/te16-ready-lens-canvas.png` })

    // ── 5. the inbox follows too (pending-only queue: ready/blocked/urgent) ─
    await page.locator('.app-nav .app-nav-link', { hasText: 'Inbox' }).click()
    await expect(page.locator('.inbox-view')).toBeVisible()
    await expect(
      page.locator('.inbox-toolbar .lens-chip[data-lens="ready"]'),
    ).toHaveClass(/\bon\b/)
    // Ready: D (and SMOKE) qualify; B (blocked on H) is filtered out.
    // (Rows render only once their group expands — find it by title.)
    const smokeGroupToggle = page
      .locator('.inbox-group', { hasText: 'TE16-ERGO-SMOKE' })
      .locator('.inbox-group-toggle')
    await smokeGroupToggle.first().click()
    await expect(page.locator(`.inbox-row[data-facet-id="${d}"]`)).toBeVisible()
    await expect(page.locator(`.inbox-row[data-facet-id="${b}"]`)).toHaveCount(0)
    // Blocked: exactly the other way around.
    await page.locator('.inbox-toolbar .lens-chip[data-lens="blocked"]').click()
    await expect(page.locator(`.inbox-row[data-facet-id="${b}"]`)).toBeVisible()
    await expect(page.locator(`.inbox-row[data-facet-id="${d}"]`)).toHaveCount(0)
    await page.screenshot({ path: `${SHOTS}/te16-blocked-lens-inbox.png` })

    // ── 6. session persistence + URL contract ──────────────────────────────
    // The URL still carries ONLY the v5 params (?open from the canvas
    // expansion is legitimate) — lens and filter-mode never enter it.
    const params = [...new URLSearchParams(new URL(page.url()).search).keys()]
    expect(
      params.every((k) => ['root', 'sel', 'open', 'hid', 'arch', 'z'].includes(k)),
      `URL params stay within the v5 contract (got: ${params.join(',')})`,
    ).toBe(true)
    await page.reload()
    await expect(page.locator('.inbox-view')).toBeVisible({ timeout: 30000 })
    await expect(
      page.locator('.inbox-toolbar .lens-chip[data-lens="blocked"]'),
    ).toHaveClass(/\bon\b/) // sessionStorage survived the reload
  } finally {
    for (const id of [d, b, h, a, smoke]) {
      if (!id) continue
      for await (const ev of t.facet.delete(id)) {
        if (ev.type === 'facet_deleted') console.log('[smoke] deleted', ev.id)
      }
      let gone = true
      for await (const ev of t.facet.get(id)) {
        if (ev.type === 'facet_detail') gone = false
      }
      if (!gone) throw new Error(`smoke facet ${id} still resolves after delete`)
    }
    t.done()
  }
})
