// Playwright suite for the DAG zoom chrome (TE-1 follow-up):
//   1. ctrl/cmd+wheel zooms out about the cursor — more of the graph fits
//      the viewport (the ~2300px dense-merge pain case)
//   2. the ⤢ fit button / key `0` frame the visible node set; key `1` is 100%
//   3. edge endpoints still touch their cards at 0.5× (sample-point
//      assertion, scale-mapped like the layout-suite edge checks)
//   4. space-drag pans without selecting; middle-drag pans too
//   5. ?z= persists: replaceState while zooming, full reload round-trip
//   6. the sibling-drift discipline holds at 0.5× (FLIP normalization)
//   7. the inbox is untouched (zoom is DAG-only chrome)
//
// READ-ONLY against live trak. Assumes vite on :3300 and trak on :44107
// (playwright.config.ts).

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots'
mkdirSync(SHOTS, { recursive: true })

/** Sign in if the login form is showing (idp-first path — post-cutover trak
 *  accepts only the idp's RS256 tokens), then wait for the DAG to paint. */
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

const storeZoom = (page: Page): Promise<number> =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page.evaluate(() => (window as any).__trakStore.zoom())

const setZoom = async (page: Page, z: number): Promise<void> => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.evaluate((v) => (window as any).__trakStore.setZoom(v), z)
  await page.waitForTimeout(100)
}

/** Cards fully inside the scroll container's client box. */
async function cardsFullyVisible(page: Page): Promise<number> {
  return page.evaluate(() => {
    const sc = document.querySelector('.dag-scroll')!.getBoundingClientRect()
    let n = 0
    for (const el of document.querySelectorAll('.dag-node[data-node-id]')) {
      const r = el.getBoundingClientRect()
      if (r.left >= sc.left && r.right <= sc.right && r.top >= sc.top && r.bottom <= sc.bottom)
        n++
    }
    return n
  })
}

/** Open the dense pair (USERS-TENANTS + AUTHZ) — the ~2300px merged graph. */
async function openDense(page: Page): Promise<void> {
  await expand(page, await idByTitle(page, 'USERS-TENANTS'))
  await expand(page, await idByTitle(page, 'AUTHZ'))
  await page.waitForTimeout(400)
}

// ─── flow 1: ctrl+wheel zooms out, cursor-anchored — more nodes visible ─────

test('flow 1: ctrl+wheel zoom-out fits more of the dense graph in the viewport', async ({
  page,
}) => {
  await boot(page)
  await openDense(page)

  // Precondition: the merged graph genuinely overflows (the scroll-only pain).
  const overflow = await page.evaluate(() => {
    const el = document.querySelector('.dag-scroll')!
    return el.scrollWidth > el.clientWidth
  })
  expect(overflow).toBe(true)
  const visibleBefore = await cardsFullyVisible(page)

  // Real gesture path: ctrl held + wheel over the canvas center.
  const sc = (await page.locator('.dag-scroll').boundingBox())!
  await page.mouse.move(sc.x + sc.width / 2, sc.y + sc.height / 2)
  await page.keyboard.down('Control')
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 240)
  await page.keyboard.up('Control')
  await page.waitForTimeout(200)

  const z = await storeZoom(page)
  expect(z).toBeLessThan(0.85)
  expect(z).toBeGreaterThanOrEqual(0.2)
  // The transform is live on the canvas…
  const matrix = await page
    .locator('.dag-root-row')
    .evaluate((el) => getComputedStyle(el).transform)
  expect(matrix.startsWith('matrix(')).toBe(true)
  expect(parseFloat(matrix.slice('matrix('.length))).toBeCloseTo(z, 3)
  // …the viewport assertion: zoomed out shows strictly more whole cards…
  const visibleAfter = await cardsFullyVisible(page)
  console.log(`[zoom] z=${z.toFixed(2)} cards fully visible ${visibleBefore} -> ${visibleAfter}`)
  expect(visibleAfter).toBeGreaterThan(visibleBefore)
  // …and the URL carries ?z= (replaceState idiom).
  expect(new URL(page.url()).searchParams.get('z')).toBe(String(Math.round(z * 100) / 100))
  await page.screenshot({ path: `${SHOTS}/zoom-flow1-wheel-out.png` })
})

// ─── flow 2: fit button + keyboard 0 / 1 ────────────────────────────────────

test('flow 2: fit frames the open set; key 1 returns to 100%; key 0 fits', async ({ page }) => {
  await boot(page)
  await openDense(page)

  await page.locator('.dag-zoom-fit').click()
  await page.waitForTimeout(200)
  const zFit = await storeZoom(page)
  expect(zFit).toBeLessThan(1) // dense graph must shrink to fit
  // Framed: no scroll overflow in either axis.
  const framed = await page.evaluate(() => {
    const el = document.querySelector('.dag-scroll')!
    return { w: el.scrollWidth - el.clientWidth, h: el.scrollHeight - el.clientHeight }
  })
  expect(framed.w).toBeLessThanOrEqual(0)
  expect(framed.h).toBeLessThanOrEqual(0)
  // Every visible card sits fully inside the viewport.
  const total = await page.locator('.dag-node[data-node-id]').count()
  expect(await cardsFullyVisible(page)).toBe(total)
  await page.screenshot({ path: `${SHOTS}/zoom-flow2-fit.png` })

  // Key `1` → exactly 100%, control reads 100%.
  await page.keyboard.press('1')
  await page.waitForTimeout(100)
  expect(await storeZoom(page)).toBe(1)
  await expect(page.locator('.dag-zoom-level')).toHaveText('100%')

  // Key `0` → back to the same fit factor.
  await page.keyboard.press('0')
  await page.waitForTimeout(100)
  expect(await storeZoom(page)).toBeCloseTo(zFit, 6)
})

// ─── flow 3: edge endpoints touch their cards at 0.5× ───────────────────────

test('flow 3: at 0.5× every dep edge starts and ends on its endpoint cards', async ({
  page,
}) => {
  await boot(page)
  await expand(page, await idByTitle(page, 'PARITY'))
  await expand(page, await idByTitle(page, 'USERS-TENANTS'))
  // Edges stream in the background.
  await expect
    .poll(
      async () =>
        page.evaluate(
          () => document.querySelectorAll('[data-edge-key]:not([data-edge-key^="contain:"])').length,
        ),
      { timeout: 30000 },
    )
    .toBeGreaterThan(0)

  await setZoom(page, 0.5)
  await page.waitForTimeout(200)

  // Sample-point assertion (the layout-suite idiom, scale-mapped): the
  // path's first/last points — mapped to viewport px by the zoom factor —
  // must land on (within 8px of) the upstream/downstream card rects, which
  // gBCR already returns scaled.
  const violations = await page.evaluate(() => {
    const Z = 0.5
    const TOL = 8
    const out: string[] = []
    const near = (x: number, y: number, r: DOMRect): boolean =>
      x >= r.left - TOL && x <= r.right + TOL && y >= r.top - TOL && y <= r.bottom + TOL
    for (const g of document.querySelectorAll<SVGGElement>('[data-edge-key]')) {
      const key = g.getAttribute('data-edge-key')!
      if (key.startsWith('contain:')) continue
      const line = g.querySelector<SVGPathElement>('.dag-edge-line')
      if (!line) continue
      const len = line.getTotalLength()
      if (!Number.isFinite(len) || len === 0) continue
      const svgR = line.ownerSVGElement!.getBoundingClientRect()
      const [up, down] = key.split('->')
      const upR = document
        .querySelector(`.dag-node[data-node-id="${up}"]`)
        ?.getBoundingClientRect()
      const downR = document
        .querySelector(`.dag-node[data-node-id="${down}"]`)
        ?.getBoundingClientRect()
      if (!upR || !downR) continue
      const a = line.getPointAtLength(0)
      const b = line.getPointAtLength(len)
      // Path points are world coords — scale them; svgR is already visual.
      const ax = svgR.left + a.x * Z
      const ay = svgR.top + a.y * Z
      const bx = svgR.left + b.x * Z
      const by = svgR.top + b.y * Z
      if (!near(ax, ay, upR)) out.push(`${key}: start detached from upstream card`)
      if (!near(bx, by, downR)) out.push(`${key}: end detached from downstream card`)
    }
    return out
  })
  expect(violations).toEqual([])
  await page.screenshot({ path: `${SHOTS}/zoom-flow3-edges-half.png` })
})

// ─── flow 4: pan (space-drag + middle-drag); plain scroll untouched ─────────

test('flow 4: space-drag and middle-drag pan the canvas without selecting', async ({
  page,
}) => {
  await boot(page)
  await openDense(page)

  const sc = (await page.locator('.dag-scroll').boundingBox())!
  const cx = sc.x + sc.width / 2
  const cy = sc.y + sc.height / 2
  const scrollPos = () =>
    page.evaluate(() => {
      const el = document.querySelector('.dag-scroll')!
      return { left: el.scrollLeft, top: el.scrollTop }
    })

  // Space-drag right/down scrolls left/up (content follows the hand).
  const before = await scrollPos()
  await page.keyboard.down('Space')
  await page.mouse.move(cx, cy)
  await page.mouse.down()
  await page.mouse.move(cx - 180, cy - 120, { steps: 8 })
  await page.mouse.up()
  await page.keyboard.up('Space')
  const after = await scrollPos()
  expect(after.left - before.left).toBeGreaterThan(100)
  expect(after.top - before.top).toBeGreaterThan(60)
  // The drag's trailing click selected nothing.
  expect(await page.locator('.dag-node.selected').count()).toBe(0)

  // Middle-drag pans back.
  await page.mouse.move(cx, cy)
  await page.mouse.down({ button: 'middle' })
  await page.mouse.move(cx + 150, cy + 80, { steps: 8 })
  await page.mouse.up({ button: 'middle' })
  const back = await scrollPos()
  expect(back.left).toBeLessThan(after.left)
  expect(back.top).toBeLessThan(after.top)

  // Plain wheel still scrolls (no zoom side effect).
  const zBefore = await storeZoom(page)
  await page.mouse.wheel(0, 200)
  await page.waitForTimeout(100)
  expect(await storeZoom(page)).toBe(zBefore)
})

// ─── flow 5: ?z= deep-link round trip ───────────────────────────────────────

test('flow 5: zoom persists in the URL and survives a reload', async ({ page }) => {
  await boot(page)
  await openDense(page)
  await setZoom(page, 0.5)

  expect(new URL(page.url()).searchParams.get('z')).toBe('0.5')

  await page.reload()
  await ensureLoggedIn(page)
  await page.waitForTimeout(400)
  expect(await storeZoom(page)).toBe(0.5)
  expect(new URL(page.url()).searchParams.get('z')).toBe('0.5')
  const matrix = await page
    .locator('.dag-root-row')
    .evaluate((el) => getComputedStyle(el).transform)
  expect(parseFloat(matrix.slice('matrix('.length))).toBeCloseTo(0.5, 3)
  await expect(page.locator('.dag-zoom-level')).toHaveText('50%')

  // Back to 100% drops the param (defaults never serialize).
  await page.locator('.dag-zoom-level').click()
  await page.waitForTimeout(100)
  expect(new URL(page.url()).searchParams.get('z')).toBeNull()
})

// ─── flow 6: the 0px sibling-drift discipline holds at 0.5× ─────────────────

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

test('flow 6: expanding PARITY at 0.5× moves pre-existing cards 0px', async ({ page }) => {
  await boot(page)
  const ut = await idByTitle(page, 'USERS-TENANTS')
  const parity = await idByTitle(page, 'PARITY')
  await expand(page, ut)
  // Let the background edge stream finish so no edge-driven re-layout
  // pollutes the drift window (same discipline as the interactions suite).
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
  await page.waitForTimeout(450)

  await setZoom(page, 0.5)
  const before = await cardBoxes(page)
  expect(Object.keys(before).length).toBeGreaterThan(5)
  await expand(page, parity)
  await page.waitForTimeout(300)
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
  console.log(`[drift@0.5] expanding PARITY moved pre-existing cards max ${worst.toFixed(2)}px (worst: ${who})`)
  expect(worst).toBeLessThan(1) // target 0; sub-pixel rounding tolerated
  await page.screenshot({ path: `${SHOTS}/zoom-flow6-drift-half.png` })
})

// ─── flow 7: the inbox is untouched (zoom is DAG-only chrome) ───────────────

test('flow 7: inbox shows no zoom chrome; the DAG keeps its factor across the switch', async ({
  page,
}) => {
  await boot(page, '/dag?z=0.5')
  await expect(page.locator('.dag-zoom-ctrl')).toBeVisible()
  expect(await storeZoom(page)).toBe(0.5)

  await page.locator('.app-nav-link', { hasText: 'Inbox' }).click()
  await expect(page.locator('.inbox-view')).toBeVisible()
  await expect(page.locator('.dag-zoom-ctrl')).toHaveCount(0)
  // The shared query contract keeps the DAG working set — z included.
  expect(new URL(page.url()).searchParams.get('z')).toBe('0.5')

  await page.locator('.app-nav-link', { hasText: 'DAG' }).click()
  await page.waitForSelector('.dag-node', { timeout: 30000 })
  expect(await storeZoom(page)).toBe(0.5)
  await expect(page.locator('.dag-zoom-level')).toHaveText('50%')
})
