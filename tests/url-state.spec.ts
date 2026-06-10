// Playwright tests for the nav-consolidation URL contract: ScopeStore <->
// window.location bidirectional sync over the two-destination IA
// (/inbox + /b/:facetId). These exercise the contract end-to-end against a
// live trak-ui (default :3000; override with PW_BASE_URL). They do NOT take
// screenshots — assertions are purely on page.url() and history.length.
//
// Conventions:
//  * Each test does its own page.goto so the app boots fresh.
//  * Helpers live in this file so it stays self-contained.

import { test, expect, type Page } from '@playwright/test'

/** Login if the form is on screen. After the first run the cookie persists. */
async function loginIfNeeded(page: Page): Promise<void> {
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 1000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
}

/** Wait for the trak store to register itself (any destination). */
async function waitForStoreReady(page: Page): Promise<void> {
  await page.waitForFunction(() => Boolean((window as any).__trakStore), {
    timeout: 15000,
  })
}

/** Wait for the Browse graph data to land in the store. */
async function waitForGraphData(page: Page): Promise<void> {
  await page.waitForFunction(() => Boolean((window as any).__trakStore?.graph?.()), {
    timeout: 30000,
  })
}

/** Find the first node with children (childCount > 0) — any drill target. */
async function findDrillableNode(page: Page): Promise<{ id: string; title: string } | null> {
  return await page.evaluate(() => {
    const store = (window as any).__trakStore
    const g = store?.graph?.()
    if (!g) return null
    for (const n of g.nodes) {
      if (n.childCount > 0) return { id: n.id as string, title: n.title as string }
    }
    return null
  })
}

/** path + search of the current URL, for compact string assertions. */
function pathAndSearch(page: Page): string {
  const url = new URL(page.url())
  return url.pathname + url.search
}

// Capture browser errors only — successful runs stay quiet.
test.beforeEach(({ page }) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
})

test('1. boot at / canonicalizes to /inbox (default landing)', async ({ page }) => {
  await page.goto('/')
  await loginIfNeeded(page)
  await waitForStoreReady(page)

  expect(pathAndSearch(page)).toBe('/inbox')
  const dest = await page.evaluate(() => (window as any).__trakStore.dest())
  expect(dest).toBe('inbox')
  await expect(page.locator('.inbox-view')).toBeVisible()
})

test('2. shell nav to browse pushes /b; back returns to /inbox', async ({ page }) => {
  await page.goto('/')
  await loginIfNeeded(page)
  await waitForStoreReady(page)
  expect(pathAndSearch(page)).toBe('/inbox')

  const histBefore = await page.evaluate(() => window.history.length)
  await page.locator('.shell-nav').getByRole('button', { name: /browse/ }).click()
  await page.waitForFunction(() => (window as any).__trakStore.dest() === 'browse', {
    timeout: 5000,
  })
  expect(pathAndSearch(page)).toBe('/b')
  const histAfter = await page.evaluate(() => window.history.length)
  expect(histAfter).toBe(histBefore + 1)

  await page.goBack()
  await page.waitForFunction(() => (window as any).__trakStore.dest() === 'inbox', {
    timeout: 5000,
  })
  expect(pathAndSearch(page)).toBe('/inbox')
})

test('3. deep link /b/<id> cold-load builds the ancestry breadcrumb', async ({ page }) => {
  // Find a real drillable facet id by booting Browse first.
  await page.goto('/b')
  await loginIfNeeded(page)
  await waitForGraphData(page)
  const target = await findDrillableNode(page)
  expect(target).toBeTruthy()

  // Cold-load the deep link.
  await page.goto(`/b/${target!.id}`)
  await loginIfNeeded(page)
  await waitForStoreReady(page)

  // The crumb resolves from ancestry: workspace + the facet (titled, not a
  // raw uuid) once resolveChain lands.
  await page.waitForFunction(
    (t) => {
      const s = (window as any).__trakStore
      const frames = s.scope()
      const last = frames[frames.length - 1]
      return last && last.rootId === t.id && last.title === t.title
    },
    target,
    { timeout: 15000 },
  )
  const frames = await page.evaluate(() =>
    (window as any).__trakStore.scope().map((f: { rootId: string | null }) => f.rootId),
  )
  expect(frames[0]).toBeNull() // implicit workspace frame
  expect(frames[frames.length - 1]).toBe(target!.id)
  // The visible breadcrumb shows the title, not the uuid.
  await expect(page.locator('.scope-header .breadcrumb')).toContainText(target!.title)
})

test('4. lens switch updates ?lens= via replace (no history growth)', async ({ page }) => {
  await page.goto('/b')
  await loginIfNeeded(page)
  await waitForStoreReady(page)

  const histBefore = await page.evaluate(() => window.history.length)
  await page.locator('.lens-menu').getByRole('button', { name: /^graph$/ }).click()
  await page.waitForFunction(() => (window as any).__trakStore.lens() === 'graph', {
    timeout: 5000,
  })
  expect(pathAndSearch(page)).toBe('/b?lens=graph')
  const histAfter = await page.evaluate(() => window.history.length)
  expect(histAfter).toBe(histBefore)
})

test('5. selecting a facet sets ?sel= via replace (no history growth)', async ({ page }) => {
  await page.goto('/b')
  await loginIfNeeded(page)
  await waitForGraphData(page)
  const target = await findDrillableNode(page)
  expect(target).toBeTruthy()

  const histBefore = await page.evaluate(() => window.history.length)
  // Click the outline row — single click selects, even for containers.
  await page
    .locator(`.tree-row[data-facet-id="${target!.id}"] .tree-title`)
    .click()
  await page.waitForFunction(
    (id) => (window as any).__trakStore.selected() === id,
    target!.id,
    { timeout: 5000 },
  )
  expect(pathAndSearch(page)).toBe(`/b?sel=${target!.id}`)
  await expect(page.locator('.detail-panel')).toBeVisible()
  const histAfter = await page.evaluate(() => window.history.length)
  expect(histAfter).toBe(histBefore)

  // esc-equivalent: close button clears sel.
  await page.locator('.detail-panel .detail-close').click()
  await page.waitForFunction(() => (window as any).__trakStore.selected() === null, {
    timeout: 3000,
  })
  expect(pathAndSearch(page)).toBe('/b')
})

test('6. drill pushes /b/<id>; back returns to /b', async ({ page }) => {
  await page.goto('/b')
  await loginIfNeeded(page)
  await waitForGraphData(page)
  const target = await findDrillableNode(page)
  expect(target).toBeTruthy()

  const histBefore = await page.evaluate(() => window.history.length)
  // Double-click = the drill gesture.
  await page
    .locator(`.tree-row[data-facet-id="${target!.id}"] .tree-title`)
    .dblclick()
  await page.waitForFunction(
    (id) => {
      const s = (window as any).__trakStore
      return s.scope().some((f: { rootId: string | null }) => f.rootId === id)
    },
    target!.id,
    { timeout: 10000 },
  )
  expect(new URL(page.url()).pathname).toBe(`/b/${target!.id}`)
  const histAfter = await page.evaluate(() => window.history.length)
  expect(histAfter).toBe(histBefore + 1)

  await page.goBack()
  await page.waitForFunction(
    () => (window as any).__trakStore.scope().length === 1,
    null,
    { timeout: 5000 },
  )
  expect(new URL(page.url()).pathname).toBe('/b')
})

test('7. typing in search updates ?q= via replace', async ({ page }) => {
  await page.goto('/b')
  await loginIfNeeded(page)
  await waitForGraphData(page)

  const histBefore = await page.evaluate(() => window.history.length)
  const input = page.getByPlaceholder(/search/i)
  await input.fill('')
  for (const ch of 'abcde') {
    await input.press(ch)
  }
  await page.waitForFunction(() => (window as any).__trakStore.query() === 'abcde', {
    timeout: 3000,
  })
  expect(pathAndSearch(page)).toBe('/b?q=abcde')
  const histAfter = await page.evaluate(() => window.history.length)
  expect(histAfter - histBefore).toBeLessThanOrEqual(1)
})

test('8. drill while q is non-empty clears q; back restores it', async ({ page }) => {
  await page.goto('/b')
  await loginIfNeeded(page)
  await waitForGraphData(page)
  const target = await findDrillableNode(page)
  expect(target).toBeTruthy()

  const input = page.getByPlaceholder(/search/i)
  await input.fill(target!.title.slice(0, 3))
  await page.waitForFunction(() => (window as any).__trakStore.query().length > 0, {
    timeout: 3000,
  })
  const beforeDrill = pathAndSearch(page)
  expect(new URL(page.url()).searchParams.get('q')).toBeTruthy()

  // Drill via the store (the gesture itself is covered in test 6).
  await page.evaluate(
    (t) => (window as any).__trakStore.drill(t.id, t.title),
    target,
  )
  await page.waitForFunction(
    (id) => {
      const s = (window as any).__trakStore
      return s.scope().some((f: { rootId: string | null }) => f.rootId === id)
    },
    target!.id,
    { timeout: 5000 },
  )
  const afterDrill = new URL(page.url())
  expect(afterDrill.pathname).toBe(`/b/${target!.id}`)
  expect(afterDrill.searchParams.get('q')).toBeNull()
  expect(afterDrill.searchParams.get('sel')).toBeNull()

  await page.goBack()
  await page.waitForFunction(() => (window as any).__trakStore.query().length > 0, {
    timeout: 5000,
  })
  expect(pathAndSearch(page)).toBe(beforeDrill)
})

test('9. legacy ?scope=&view= URL redirects to the v2 shape', async ({ page }) => {
  // Find a real facet id first.
  await page.goto('/b')
  await loginIfNeeded(page)
  await waitForGraphData(page)
  const target = await findDrillableNode(page)
  expect(target).toBeTruthy()

  // Legacy flow view at a scope -> /b/<id> (flow lives in the detail panel).
  await page.goto(`/?scope=${target!.id}&view=flow`)
  await loginIfNeeded(page)
  await waitForStoreReady(page)
  expect(pathAndSearch(page)).toBe(`/b/${target!.id}`)

  // Legacy inbox view -> /inbox.
  await page.goto('/?view=inbox')
  await waitForStoreReady(page)
  expect(pathAndSearch(page)).toBe('/inbox')

  // Legacy treemap -> map lens.
  await page.goto(`/?scope=${target!.id}&view=treemap`)
  await waitForStoreReady(page)
  expect(pathAndSearch(page)).toBe(`/b/${target!.id}?lens=map`)
})

test('10. layout picker change updates URL with no history growth', async ({ page }) => {
  await page.goto('/b?lens=graph')
  await loginIfNeeded(page)
  await waitForGraphData(page)
  await page.waitForSelector('.layout-picker', { timeout: 15000 })

  const histBefore = await page.evaluate(() => window.history.length)
  await page.locator('.layout-picker').selectOption('tree')
  await page.waitForFunction(
    () => (window as any).__trakStore.layout() === 'tree',
    null,
    { timeout: 3000 },
  )
  expect(pathAndSearch(page)).toBe('/b?lens=graph&layout=tree')
  const histAfter = await page.evaluate(() => window.history.length)
  expect(histAfter).toBe(histBefore)
})

test('11. lens round-trip graph -> outline -> graph preserves scope and selection', async ({
  page,
}) => {
  await page.goto('/b')
  await loginIfNeeded(page)
  await waitForGraphData(page)
  const target = await findDrillableNode(page)
  expect(target).toBeTruthy()

  // Select something, then cycle lenses.
  await page.evaluate((id) => (window as any).__trakStore.setSelected(id), target!.id)
  await page.locator('.lens-menu').getByRole('button', { name: /^graph$/ }).click()
  await page.waitForSelector('.sigma-container canvas', { timeout: 15000 })
  await page.waitForFunction(() => Boolean((window as any).__sigma), { timeout: 10000 })

  await page.locator('.lens-menu').getByRole('button', { name: /^outline$/ }).click()
  await page.waitForSelector('.tree-view', { timeout: 5000 })

  await page.locator('.lens-menu').getByRole('button', { name: /^graph$/ }).click()
  await page.waitForSelector('.sigma-container canvas', { timeout: 15000 })
  // Sigma must re-register cleanly after dispose/recreate.
  await page.waitForFunction(() => Boolean((window as any).__sigma), { timeout: 10000 })

  const state = await page.evaluate(() => {
    const s = (window as any).__trakStore
    return { sel: s.selected(), scopeLen: s.scope().length, lens: s.lens() }
  })
  expect(state.sel).toBe(target!.id)
  expect(state.lens).toBe('graph')
  expect(pathAndSearch(page)).toBe(`/b?lens=graph&sel=${target!.id}`)
})
