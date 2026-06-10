import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SCREENSHOTS = 'tests/screenshots'
mkdirSync(SCREENSHOTS, { recursive: true })

// CRED-SINK-4 — a real facet with depends_on edges to CRED-SINK-1/2/3, used
// for the detail panel's deps tab capture.
const DEPS_FACET_ID = '02d74d0e-69b2-4874-b89a-0b6e31a0b0e0'

/**
 * Log in if the form is visible. After a reload the auth token may persist
 * in localStorage, in which case the form never appears.
 */
async function loginIfNeeded(page: Page): Promise<void> {
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 1000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
}

/** Wait for the graph lens to be ready: canvas mounted + loading overlay gone. */
async function waitForGraphReady(page: Page): Promise<void> {
  await page.waitForSelector('.sigma-container canvas', { timeout: 15000 })
  await page.waitForFunction(
    () => {
      const overlays = Array.from(document.querySelectorAll('.scope-main > .overlay'))
      return !overlays.some((el) => (el.textContent ?? '').toLowerCase().includes('loading'))
    },
    { timeout: 30000 },
  )
  // Wait for the renderer to register itself on window and for first paint.
  await page.waitForFunction(() => Boolean((window as any).__sigma), { timeout: 5000 })
  await page.waitForTimeout(1500)
}

/**
 * Drive Sigma's camera directly. `ratio` is Sigma's zoom (smaller = closer).
 * `xFrac` / `yFrac` are normalised 0..1 over the graph extent.
 */
async function setCamera(
  page: Page,
  ratio: number,
  xFrac: number,
  yFrac: number,
): Promise<void> {
  await page.evaluate(
    ({ ratio, xFrac, yFrac }) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sigma = (window as any).__sigma
      if (!sigma) throw new Error('window.__sigma not set')
      const cam = sigma.getCamera()
      cam.setState({ x: xFrac, y: yFrac, ratio, angle: 0 })
      sigma.refresh()
    },
    { ratio, xFrac, yFrac },
  )
  await page.waitForTimeout(400)
}

/** Find a Sigma node id by label (null if absent). */
async function findNodeByLabel(page: Page, label: string): Promise<string | null> {
  return await page.evaluate((wantLabel) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sig = (window as any).__sigma
    if (!sig) return null
    const g = sig.getGraph()
    let target: string | null = null
    g.forEachNode((id: string, attrs: { label?: string }) => {
      if (target) return
      if (attrs.label === wantLabel) target = id
    })
    return target
  }, label)
}

test('browse renders every lens with reasonable layout', async ({ page }) => {
  page.on('console', (msg) => console.log(`[browser/${msg.type()}]`, msg.text()))
  page.on('pageerror', (err) => console.log(`[browser/error]`, err.message))

  // The graph is a LENS inside Browse now (the default landing is the inbox).
  await page.goto('/b?lens=graph')
  await loginIfNeeded(page)
  await waitForGraphReady(page)

  // 01 — as-is fit at default zoom.
  await page.screenshot({ path: `${SCREENSHOTS}/01-fit.png`, fullPage: false })

  // 02 — zoom way out (ratio > 1 = wider field of view).
  await setCamera(page, 2.5, 0.5, 0.5)
  await page.screenshot({ path: `${SCREENSHOTS}/02-zoomed-out.png` })

  // 03 — zoom into the epic tier.
  await setCamera(page, 0.18, 0.5, 0.33)
  await page.screenshot({ path: `${SCREENSHOTS}/03-zoom-middle.png` })

  // 04 — zoom into the leaves tier.
  await setCamera(page, 0.12, 0.5, 0.67)
  await page.screenshot({ path: `${SCREENSHOTS}/04-zoom-leaves.png` })

  // 05 — search filter active. Reset camera to fit, then type query.
  await setCamera(page, 1.0, 0.5, 0.5)
  await page.getByPlaceholder(/search/i).fill('TRAK')
  await page.waitForTimeout(800)
  await page.screenshot({ path: `${SCREENSHOTS}/05-search-trak.png` })

  // Clear the search before drilling so highlight state doesn't bleed in.
  await page.getByPlaceholder(/search/i).fill('')
  await page.waitForTimeout(300)

  // 06 — single-click selects (detail panel opens — containers included,
  // the headline fix), then drill via the store and capture the new scope.
  const hyperforge = (await findNodeByLabel(page, 'hyperforge'))
    ?? (await page.evaluate(() => {
      // Fallback: biggest node (likely a root).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sig = (window as any).__sigma
      let target: string | null = null
      let bestSize = -1
      sig.getGraph().forEachNode((id: string, attrs: { size?: number }) => {
        const s = attrs.size ?? 0
        if (s > bestSize) {
          bestSize = s
          target = id
        }
      })
      return target
    }))
  expect(hyperforge).toBeTruthy()

  await page.evaluate((id) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sig = (window as any).__sigma
    sig.emit('clickNode', { node: id })
  }, hyperforge)
  await expect(page.locator('.detail-panel')).toBeVisible({ timeout: 10000 })
  await page.waitForTimeout(600)
  await page.screenshot({ path: `${SCREENSHOTS}/06a-container-selected.png` })

  // Drill (double-click gesture, driven via the store for determinism).
  await page.evaluate((id) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const store = (window as any).__trakStore
    const node = store.graph().byId.get(id)
    store.drill(id, node?.title ?? id)
  }, hyperforge)
  await waitForGraphReady(page)
  await page.waitForTimeout(800)
  await page.screenshot({ path: `${SCREENSHOTS}/06-drilled-hyperforge.png` })

  // 07 — click the workspace breadcrumb to navigate back.
  await page.locator('.scope-header .breadcrumb .crumb').first().click()
  await waitForGraphReady(page)
  await page.waitForTimeout(800)
  await page.screenshot({ path: `${SCREENSHOTS}/07-back-to-workspace.png` })

  // ── Layout picker ────────────────────────────────────────────────────
  await setCamera(page, 1.0, 0.5, 0.5)
  await page.locator('.layout-picker').selectOption('tree')
  await page.waitForTimeout(1500)
  await setCamera(page, 1.0, 0.5, 0.5)
  await page.screenshot({ path: `${SCREENSHOTS}/08-layout-tree.png` })

  await page.locator('.layout-picker').selectOption('radial')
  await page.waitForTimeout(2000)
  await setCamera(page, 1.0, 0.5, 0.5)
  await page.screenshot({ path: `${SCREENSHOTS}/09-layout-radial.png` })

  await page.locator('.layout-picker').selectOption('force')
  await page.waitForTimeout(3000)
  await setCamera(page, 1.0, 0.5, 0.5)
  await page.screenshot({ path: `${SCREENSHOTS}/10-layout-force.png` })
  await page.locator('.layout-picker').selectOption('radial')
  await page.waitForTimeout(1000)

  // ── Lens menu ────────────────────────────────────────────────────────
  // Capture each lens; switching is instantaneous (data is shared via the
  // scope store). Sigma must dispose/recreate cleanly across switches.
  for (const lens of ['outline', 'board', 'graph'] as const) {
    await page
      .locator('.lens-menu')
      .getByRole('button', { name: new RegExp(`^${lens}$`) })
      .click()
    await page.waitForTimeout(800)
    await page.screenshot({ path: `${SCREENSHOTS}/lens-${lens}.png` })
  }
  // After the outline->board->graph cycle the Sigma global must be live again.
  await page.waitForFunction(() => Boolean((window as any).__sigma), { timeout: 10000 })

  // ── Map lens (treemap) ───────────────────────────────────────────────
  // Loads the FULL subtree (~900 nodes) — generous wait.
  await page.locator('.lens-menu').getByRole('button', { name: /^map$/ }).click()
  await page.waitForFunction(
    () => {
      const overlays = Array.from(document.querySelectorAll('.treemap-view .overlay'))
      return !overlays.some((el) =>
        (el.textContent ?? '').toLowerCase().includes('loading'),
      )
    },
    { timeout: 60000 },
  )
  await page.waitForTimeout(800)
  await page.screenshot({ path: `${SCREENSHOTS}/lens-map.png` })

  // ── Detail panel: deps tab (FlowView reborn) ─────────────────────────
  // Select CRED-SINK-4 (depends on CRED-SINK-1/2/3) and open its deps tab.
  await page.evaluate((id) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(window as any).__trakStore.setSelected(id)
  }, DEPS_FACET_ID)
  await expect(page.locator('.detail-panel')).toBeVisible({ timeout: 10000 })
  await page.locator('.detail-tab', { hasText: 'deps' }).click()
  await expect(page.locator('.detail-panel .deps-flow .flow-svg')).toBeVisible({
    timeout: 20000,
  })
  // The flow renders the focal + its three upstream deps.
  const flowNodes = await page.locator('.detail-panel .deps-flow .flow-node').count()
  expect(flowNodes).toBeGreaterThanOrEqual(4)
  await page.waitForTimeout(500)
  await page.screenshot({ path: `${SCREENSHOTS}/detail-deps-tab.png` })

  // eslint-disable-next-line no-console
  console.log('screenshots saved to', SCREENSHOTS)
})
