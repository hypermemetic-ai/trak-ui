// Playwright suite for the interaction overhaul (TE-1 follow-up):
//   a. hovering an edge HIGHLIGHTS it + halos its endpoint cards — nothing
//      else changes opacity (the dim-the-rest behavior is gone)
//   b. clicking an edge hides it persistently (?hid=): header chip appears,
//      per-edge unhide + restore-all work, hide survives a reload
//   c. deep-linking ?sel=<leaf> with nothing expanded auto-reveals the
//      containment chain (ancestors expand additively), breadcrumb correct
//   d. stable expand: opening PARITY while USERS-TENANTS is open moves the
//      already-placed cards 0px (the sibling-drift discipline, live)
//   e. the explicit re-layout button is the ONLY global reshuffle
//
// READ-ONLY against live trak. Assumes vite on :3300 and trak on :44107
// (playwright.config.ts).

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots'
mkdirSync(SHOTS, { recursive: true })

/** Sign in if the login form is showing (fresh loads may re-validate the
 *  session), then wait for the DAG to paint. The URL is preserved. */
async function ensureLoggedIn(page: Page): Promise<void> {
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 2500 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
  await page.waitForSelector('.dag-node', { timeout: 30000 })
}

async function boot(page: Page, path = '/dag'): Promise<void> {
  // Post-cutover reality (verified live 2026-06-10): trak accepts ONLY the
  // idp's RS256 tokens — legacy identity.login still mints HS256 but every
  // authed call rejects it, so the form's idp-first path is the one that
  // logs in. (The old legacy-pinning abort would now break login entirely.)
  await page.goto(path)
  await ensureLoggedIn(page)
  await page.waitForTimeout(400) // first measure pass
}

async function idByTitle(page: Page, prefix: string): Promise<string> {
  const id = await page.evaluate((p) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const idx = (window as any).__trakStore?.index?.()
    if (!idx) return null
    for (const n of idx.byId.values()) if (n.title.startsWith(p)) return n.id
    return null
  }, prefix)
  if (!id) throw new Error(`facet titled "${prefix}…" not loaded`)
  return id
}

const card = (page: Page, id: string) => page.locator(`.dag-node[data-node-id="${id}"]`)

async function expand(page: Page, id: string): Promise<void> {
  await card(page, id).locator('.dag-kids').click()
  await expect(card(page, id).locator('.dag-kids')).toHaveClass(/open/)
  await page.waitForTimeout(450) // FLIP settle
}

/** Wait until the background edge fetch is done (layout settles). */
async function edgesLoaded(page: Page): Promise<void> {
  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const s = (window as any).__trakStore
          return !s.edgesLoading() && s.edges().length > 0
        }),
      { timeout: 30000 },
    )
    .toBe(true)
  await page.waitForTimeout(450) // any edge-driven cluster re-layout
}

/** Viewport coordinates of a point on the edge where THIS edge's 14px hit
 *  stroke is topmost (overlapping edges can cover the geometric midpoint). */
async function edgePoint(page: Page, key: string): Promise<{ x: number; y: number }> {
  const pt = await page.evaluate((k) => {
    const g = document.querySelector(`[data-edge-key="${k}"]`)
    const line = g?.querySelector('.dag-edge-line') as SVGPathElement | null
    if (!line) return null
    line.scrollIntoView({ block: 'center', inline: 'center' })
    const len = line.getTotalLength()
    const r = line.ownerSVGElement!.getBoundingClientRect()
    for (let i = 1; i <= 19; i++) {
      const p = line.getPointAtLength((len * i) / 20)
      const x = r.left + p.x
      const y = r.top + p.y
      if (x < 2 || y < 2 || x > innerWidth - 2 || y > innerHeight - 2) continue
      const el = document.elementFromPoint(x, y)
      if (el?.closest('[data-edge-key]')?.getAttribute('data-edge-key') === k) {
        return { x, y }
      }
    }
    return null
  }, key)
  if (!pt) throw new Error(`no exposed point found on edge ${key}`)
  return pt
}

/** Open PARITY + USERS-TENANTS and resolve the CRED-SINK → UT-4 edge. */
async function crossEdgeSetup(page: Page): Promise<{ key: string; up: string; down: string }> {
  const parity = await idByTitle(page, 'PARITY')
  const ut = await idByTitle(page, 'USERS-TENANTS')
  await expand(page, parity)
  await expand(page, ut)
  const up = await idByTitle(page, 'CRED-SINK —')
  const down = await idByTitle(page, 'UT-4')
  const key = `${up}->${down}`
  await expect(page.locator(`[data-edge-key="${key}"]`)).toHaveCount(1, { timeout: 30000 })
  return { key, up, down }
}

// ─── flow a: hover an edge → additive highlight, zero dimming ───────────────

test('flow a: edge hover highlights edge + endpoints; unrelated cards keep full opacity', async ({
  page,
}) => {
  await boot(page)
  await edgesLoaded(page)
  const { key, up, down } = await crossEdgeSetup(page)
  const unrelated = await idByTitle(page, 'TRAK-EXEC')

  const restingOpacity = await card(page, unrelated).evaluate(
    (el) => getComputedStyle(el).opacity,
  )
  const restingStroke = await page
    .locator(`[data-edge-key="${key}"] .dag-edge-line`)
    .evaluate((el) => getComputedStyle(el).strokeWidth)

  const mid = await edgePoint(page, key)
  await page.mouse.move(mid.x, mid.y)
  await page.waitForTimeout(200)

  // The hovered edge brightens and thickens…
  await expect(page.locator(`[data-edge-key="${key}"]`)).toHaveClass(/hot/)
  const hotStroke = await page
    .locator(`[data-edge-key="${key}"] .dag-edge-line`)
    .evaluate((el) => getComputedStyle(el).strokeWidth)
  expect(parseFloat(hotStroke)).toBeGreaterThan(parseFloat(restingStroke))
  // …its two endpoint cards halo…
  await expect(card(page, up)).toHaveClass(/halo/)
  await expect(card(page, down)).toHaveClass(/halo/)
  // …and NOTHING dims: no card carries a dim class, the unrelated card's
  // computed opacity is untouched, unrelated edges keep their resting style.
  expect(await page.locator('.dag-node.dim').count()).toBe(0)
  expect(await page.locator('.dag-edge.cold').count()).toBe(0)
  expect(
    await card(page, unrelated).evaluate((el) => getComputedStyle(el).opacity),
  ).toBe(restingOpacity)
  await page.screenshot({ path: `${SHOTS}/interactions-a-edge-hover.png` })
})

// ─── flow b: click an edge → hidden, chip, restore, URL persistence ─────────

test('flow b: clicking an edge hides it; chip + restore + ?hid= reload round-trip', async ({
  page,
}) => {
  await boot(page)
  await edgesLoaded(page)
  const { key } = await crossEdgeSetup(page)
  const edge = page.locator(`[data-edge-key="${key}"]`)

  const mid = await edgePoint(page, key)
  await page.mouse.click(mid.x, mid.y)

  // Hidden from the canvas; the header chip appears.
  await expect(edge).toHaveCount(0)
  const chip = page.locator('.dag-hidden-chip')
  await expect(chip).toBeVisible()
  await expect(chip).toContainText('1 edge hidden')
  // Persisted in the URL with `->` written as `~`.
  expect(new URL(page.url()).searchParams.get('hid')).toBe(key.replace('->', '~'))
  await page.screenshot({ path: `${SHOTS}/interactions-b-edge-hidden.png` })

  // Survives a reload (deep-linkable).
  await page.reload()
  await ensureLoggedIn(page)
  await edgesLoaded(page)
  await expect(page.locator(`[data-edge-key="${key}"]`)).toHaveCount(0)
  await expect(page.locator('.dag-hidden-chip')).toContainText('1 edge hidden')

  // Per-edge unhide via the chip dropdown…
  await page.locator('.dag-hidden-details summary').click()
  await expect(page.locator('.dag-hidden-item')).toHaveCount(1)
  await page.locator('.dag-hidden-item').click()
  await expect(page.locator(`[data-edge-key="${key}"]`)).toHaveCount(1, { timeout: 30000 })
  await expect(page.locator('.dag-hidden-chip')).toHaveCount(0)
  expect(new URL(page.url()).searchParams.get('hid')).toBeNull()

  // …and restore-all after hiding again.
  const mid2 = await edgePoint(page, key)
  await page.mouse.click(mid2.x, mid2.y)
  await expect(page.locator(`[data-edge-key="${key}"]`)).toHaveCount(0)
  await page.locator('.dag-hidden-restore').click()
  await expect(page.locator(`[data-edge-key="${key}"]`)).toHaveCount(1)
  expect(new URL(page.url()).searchParams.get('hid')).toBeNull()
})

// ─── flow c: ?sel deep link reveals the containment chain ───────────────────

test('flow c: deep-linking a leaf with nothing expanded auto-reveals its ancestors', async ({
  page,
}) => {
  // First boot just to learn ids (the full subtree loads even collapsed).
  await boot(page)
  const te = await idByTitle(page, 'TRAK-EXEC')
  const sym = await idByTitle(page, 'SYMBIOTE')
  const leaf = await page.evaluate((symId) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const idx = (window as any).__trakStore.index()
    for (const n of idx.byId.values()) if (n.parentId === symId) return n.id
    return null
  }, sym)
  expect(leaf).toBeTruthy()

  // Cold navigation: selection only, NO ?open. (boot() — the fresh load may
  // re-validate the session and show the login form again.)
  await boot(page, `/dag?sel=${leaf}`)

  // The chain revealed: leaf on canvas + selected, both ancestors open.
  await expect(card(page, leaf!)).toBeVisible({ timeout: 15000 })
  await expect(card(page, leaf!)).toHaveClass(/selected/)
  await expect(card(page, te).locator('.dag-kids')).toHaveClass(/open/)
  await expect(card(page, sym).locator('.dag-kids')).toHaveClass(/open/)
  // The reveal is reflected in the URL open set (root-first order).
  expect(new URL(page.url()).searchParams.get('open')).toBe(`${te},${sym}`)
  // Breadcrumb walks Workload → TRAK-EXEC → SYMBIOTE.
  const crumb = page.locator('.dag-panel-crumb')
  await expect(crumb).toContainText('Workload')
  await expect(crumb).toContainText('TRAK-EXEC')
  await expect(crumb).toContainText('SYMBIOTE')
  await page.screenshot({ path: `${SHOTS}/interactions-c-ancestor-reveal.png` })
})

// ─── flows d + e: stable expand drift, explicit re-layout ───────────────────

/** Bounding boxes of every placed card, keyed by node id. */
async function cardBoxes(page: Page): Promise<Record<string, { x: number; y: number }>> {
  return page.evaluate(() => {
    const out: Record<string, { x: number; y: number }> = {}
    for (const el of document.querySelectorAll<HTMLElement>('.dag-node[data-node-id]')) {
      const r = el.getBoundingClientRect()
      out[el.dataset.nodeId!] = { x: r.x, y: r.y }
    }
    return out
  })
}

test('flows d+e: expanding PARITY moves USERS-TENANTS cards 0px; re-layout reflows globally', async ({
  page,
}) => {
  await boot(page)
  await edgesLoaded(page)
  const ut = await idByTitle(page, 'USERS-TENANTS')
  const parity = await idByTitle(page, 'PARITY')
  await expand(page, ut)
  await edgesLoaded(page) // let any edge-driven cluster re-layout settle

  // Flow d — the sibling-drift assertion, live.
  const before = await cardBoxes(page)
  expect(Object.keys(before).length).toBeGreaterThan(5) // populated graph
  await expand(page, parity)
  await page.waitForTimeout(300) // dust settles (FLIP only moves what moved)
  const after = await cardBoxes(page)
  let worst = 0
  let who = ''
  for (const [id, p] of Object.entries(before)) {
    const q = after[id]
    if (!q) continue
    const d = Math.hypot(q.x - p.x, q.y - p.y)
    if (d > worst) {
      worst = d
      who = id
    }
  }
  console.log(`[drift] expanding PARITY moved pre-existing cards max ${worst.toFixed(2)}px (worst: ${who})`)
  expect(worst).toBeLessThan(1) // target 0; sub-pixel rounding tolerated
  // PARITY's children DID appear, below the PARITY card.
  const pBox = (await card(page, parity).boundingBox())!
  const kids = await page.evaluate((pid) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const store = (window as any).__trakStore
    const idx = store.index()
    const out: string[] = []
    for (const n of idx.byId.values()) if (n.parentId === pid) out.push(n.id)
    return out.filter((id) => store.visible().has(id))
  }, parity)
  expect(kids.length).toBeGreaterThan(0)
  for (const kid of kids) {
    const r = (await card(page, kid).boundingBox())!
    expect(r.y).toBeGreaterThan(pBox.y + pBox.height - 1)
  }
  await page.mouse.move(4, 760)
  await page.waitForTimeout(150)
  await page.screenshot({ path: `${SHOTS}/interactions-d-stable-expand.png` })

  // Flow e — the explicit re-layout button is the global tidy.
  const preTidy = await cardBoxes(page)
  await page.locator('.dag-relayout').click()
  await page.waitForTimeout(600) // FLIP settle
  const tidied = await cardBoxes(page)
  let moved = 0
  for (const [id, p] of Object.entries(preTidy)) {
    const q = tidied[id]
    if (q && Math.hypot(q.x - p.x, q.y - p.y) > 8) moved++
  }
  console.log(`[relayout] global tidy moved ${moved} cards`)
  expect(moved).toBeGreaterThan(0) // it DID reshuffle, on demand only
  // Still a valid layout: every visible node placed, no overlaps.
  const overlapping = await page.evaluate(() => {
    const rs = [...document.querySelectorAll('.dag-node[data-node-id]')].map((el) =>
      el.getBoundingClientRect(),
    )
    let n = 0
    for (let i = 0; i < rs.length; i++)
      for (let j = i + 1; j < rs.length; j++) {
        const a = rs[i]!
        const b = rs[j]!
        if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) n++
      }
    return n
  })
  expect(overlapping).toBe(0)
  await page.mouse.move(4, 760)
  await page.waitForTimeout(150)
  await page.screenshot({ path: `${SHOTS}/interactions-e-relayout.png` })
})
