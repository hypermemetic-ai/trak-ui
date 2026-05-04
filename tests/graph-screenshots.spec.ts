import { test, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SCREENSHOTS = 'tests/screenshots'
mkdirSync(SCREENSHOTS, { recursive: true })

/**
 * Log in if the form is visible. After a reload the auth token may persist
 * in localStorage, in which case the form never appears and we skip straight
 * to waiting for the canvas.
 */
async function loginIfNeeded(page: Page): Promise<void> {
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 1000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
}

/** Wait for the graph view to be ready: canvas mounted + loading overlay gone. */
async function waitForGraphReady(page: Page): Promise<void> {
  await page.waitForSelector('.sigma-container canvas', { timeout: 15000 })
  await page.waitForFunction(
    () => {
      const overlays = Array.from(document.querySelectorAll('.overlay'))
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
 * `xFrac` / `yFrac` are normalised 0..1 over the graph extent (0,0 = top-left
 * of the layout bounding box; 1,1 = bottom-right).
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
      // Sigma normalises positions internally so camera x/y are in [0,1] of
      // the layout bounding box. setState replaces the state in one frame.
      cam.setState({ x: xFrac, y: yFrac, ratio, angle: 0 })
      sigma.refresh()
    },
    { ratio, xFrac, yFrac },
  )
  await page.waitForTimeout(400)
}

test('graph renders with reasonable layout', async ({ page }) => {
  page.on('console', (msg) => console.log(`[browser/${msg.type()}]`, msg.text()))
  page.on('pageerror', (err) => console.log(`[browser/error]`, err.message))

  await page.goto('/')
  await loginIfNeeded(page)
  await waitForGraphReady(page)

  // 01 — as-is fit at default zoom.
  await page.screenshot({ path: `${SCREENSHOTS}/01-fit.png`, fullPage: false })

  // 02 — zoom way out (ratio > 1 = wider field of view).
  await setCamera(page, 2.5, 0.5, 0.5)
  await page.screenshot({ path: `${SCREENSHOTS}/02-zoomed-out.png` })

  // 03 — zoom into the epic tier. Epic tier is depth=1 → graph y = 18000 of
  // 54000 = 33%. Camera y in normalised coords ≈ 0.33. Use ratio=0.18 so
  // we see ~18% of the graph extent (about 5400 graph-y units, ~30 epics
  // wide horizontally) and labels become legible.
  await setCamera(page, 0.18, 0.5, 0.33)
  await page.screenshot({ path: `${SCREENSHOTS}/03-zoom-middle.png` })

  // 04 — zoom into the leaves tier. Depth=2 → graph y = 36000 of 54000 = 67%.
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

  // 06 — drill into the "hyperforge" root by simulating a Sigma node click.
  // GraphView's onFocus handler pushes a new scope frame for nodes with
  // children, which triggers a graph reload at depth ≤ 1 of that subtree.
  const drilled = await page.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sig = (window as any).__sigma
    if (!sig) return null
    const graph = sig.getGraph()
    let target: string | null = null
    graph.forEachNode((id: string, attrs: { label?: string }) => {
      if (target) return
      if (attrs.label === 'hyperforge') target = id
    })
    if (!target) {
      // Fallback: pick the first node with the largest size (likely a root).
      let bestSize = -1
      graph.forEachNode((id: string, attrs: { size?: number }) => {
        const s = attrs.size ?? 0
        if (s > bestSize) {
          bestSize = s
          target = id
        }
      })
    }
    if (target) sig.emit('clickNode', { node: target })
    return target
  })
  // eslint-disable-next-line no-console
  console.log('drilled into node:', drilled)
  await waitForGraphReady(page)
  await page.waitForTimeout(800)
  await page.screenshot({ path: `${SCREENSHOTS}/06-drilled-hyperforge.png` })

  // 07 — click the workspace breadcrumb to navigate back.
  await page.locator('.breadcrumb .crumb').first().click()
  await waitForGraphReady(page)
  await page.waitForTimeout(800)
  await page.screenshot({ path: `${SCREENSHOTS}/07-back-to-workspace.png` })

  // ── Layout picker ────────────────────────────────────────────────────
  // 08 — explicit tree (current default; reset camera so framing is consistent).
  await setCamera(page, 1.0, 0.5, 0.5)
  await page.locator('.layout-picker').selectOption('tree')
  await page.waitForTimeout(1500)
  await setCamera(page, 1.0, 0.5, 0.5)
  await page.screenshot({ path: `${SCREENSHOTS}/08-layout-tree.png` })

  // 09 — radial layout. Concentric rings around each root.
  await page.locator('.layout-picker').selectOption('radial')
  await page.waitForTimeout(2000)
  await setCamera(page, 1.0, 0.5, 0.5)
  await page.screenshot({ path: `${SCREENSHOTS}/09-layout-radial.png` })

  // 10 — force-atlas. Organic clusters; let the relaxer settle.
  await page.locator('.layout-picker').selectOption('force')
  await page.waitForTimeout(3000)
  await setCamera(page, 1.0, 0.5, 0.5)
  await page.screenshot({ path: `${SCREENSHOTS}/10-layout-force.png` })

  // ── View switcher ───────────────────────────────────────────────────
  // Capture each non-graph view; switching is instantaneous (data is shared
  // across views via the scope store).
  for (const view of ['list', 'board', 'tree', 'graph'] as const) {
    // Match the role with a regex anchored to end of label so "tree" doesn't
    // also match "treemap" now that both exist as buttons.
    await page
      .locator('.view-switcher')
      .getByRole('button', { name: new RegExp(`\\b${view}$`) })
      .click()
    await page.waitForTimeout(500)
    await page.screenshot({ path: `${SCREENSHOTS}/view-${view}.png` })
  }

  // ── Treemap ─────────────────────────────────────────────────────────
  // The treemap loads the FULL subtree under the current scope (~900 nodes
  // at the workspace level), one facet.list round-trip per interior node,
  // so the wait is generous. The view shows a "loading full subtree…"
  // overlay until the load completes.
  await page
    .locator('.view-switcher')
    .getByRole('button', { name: /\btreemap$/ })
    .click()
  await page.waitForFunction(
    () => {
      const overlays = Array.from(document.querySelectorAll('.treemap-view .overlay'))
      return !overlays.some((el) =>
        (el.textContent ?? '').toLowerCase().includes('loading'),
      )
    },
    { timeout: 60000 },
  )
  await page.waitForTimeout(800) // let the canvas paint
  await page.screenshot({ path: `${SCREENSHOTS}/view-treemap.png` })

  // Drill into a deeper scope (trak) via the breadcrumb route: switch to
  // graph, click into a node, switch back to treemap. Easier than deriving
  // canvas click coordinates from the layout.
  await page
    .locator('.view-switcher')
    .getByRole('button', { name: /\bgraph$/ })
    .click()
  await waitForGraphReady(page)
  await page.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sig = (window as any).__sigma
    if (!sig) return
    const graph = sig.getGraph()
    let target: string | null = null
    graph.forEachNode((id: string, attrs: { label?: string }) => {
      if (target) return
      if (attrs.label === 'hyperforge') target = id
    })
    if (target) sig.emit('clickNode', { node: target })
  })
  await waitForGraphReady(page)
  await page
    .locator('.view-switcher')
    .getByRole('button', { name: /\btreemap$/ })
    .click()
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
  await page.screenshot({ path: `${SCREENSHOTS}/view-treemap-drilled.png` })

  // ── Flow view ───────────────────────────────────────────────────────
  // Set focal to a known SRP-2 facet (it has depends_on edges in both
  // directions: outgoing to SRP-1, incoming from SRP-3). Drive the store
  // directly via window.__trakStore — this is more reliable than relying
  // on the target node being visible in the current Sigma scope.
  await page.evaluate((focalId) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const store = (window as any).__trakStore
    if (store?.setFocal) store.setFocal(focalId)
  }, '548b7ae1-2754-4124-b240-0f803bd97f14')
  await page
    .locator('.view-switcher')
    .getByRole('button', { name: /\bflow$/ })
    .click()
  // Flow load is BFS over facet.links + facet.get — generous timeout to
  // accommodate transitive walk over many hops.
  await page.waitForTimeout(4000)
  await page.screenshot({ path: `${SCREENSHOTS}/view-flow-srp.png` })

  // eslint-disable-next-line no-console
  console.log('screenshots saved to', SCREENSHOTS)
})
