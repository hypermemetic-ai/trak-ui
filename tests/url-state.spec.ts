// Playwright tests for URL-3: ScopeStore <-> window.location bidirectional
// sync. These exercise the URL contract end-to-end against a live trak-ui at
// localhost:3000 (vite proxies to the trak server). They do NOT take
// screenshots — the assertions are purely on page.url() and history.length.
//
// Conventions:
//  * Each test does its own page.goto so the app boots fresh.
//  * Helpers live in this file (rather than shared with the screenshot suite)
//    so this file is self-contained and can be deleted with the URL feature
//    if it ever needs to be.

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

/** Wait for the graph view to be ready: canvas + Sigma global + first paint. */
async function waitForGraphReady(page: Page): Promise<void> {
  await page.waitForSelector('.sigma-container canvas', { timeout: 15000 })
  await page.waitForFunction(
    () => {
      const overlays = Array.from(document.querySelectorAll('.overlay'))
      return !overlays.some((el) =>
        (el.textContent ?? '').toLowerCase().includes('loading'),
      )
    },
    { timeout: 30000 },
  )
  await page.waitForFunction(() => Boolean((window as any).__sigma), { timeout: 5000 })
  await page.waitForTimeout(800)
}

/** Wait for the trak store to register itself (any view, not just graph). */
async function waitForStoreReady(page: Page): Promise<void> {
  await page.waitForFunction(() => Boolean((window as any).__trakStore), {
    timeout: 15000,
  })
}

/** Find a node in the current Sigma graph by exact label. Returns its id. */
async function findNodeByLabel(page: Page, label: string): Promise<string | null> {
  return await page.evaluate((wantLabel) => {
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

/** Find the first node with children (childCount > 0) — any drill target. */
async function findDrillableNode(page: Page): Promise<string | null> {
  return await page.evaluate(() => {
    const store = (window as any).__trakStore
    if (!store) return null
    const g = store.graph()
    if (!g) return null
    for (const n of g.nodes) {
      if (n.childCount > 0) return n.id as string
    }
    return null
  })
}

/** Find the first leaf node (childCount === 0) — for focal-click tests. */
async function findLeafNode(page: Page): Promise<string | null> {
  return await page.evaluate(() => {
    const store = (window as any).__trakStore
    if (!store) return null
    const g = store.graph()
    if (!g) return null
    for (const n of g.nodes) {
      if (n.childCount === 0) return n.id as string
    }
    return null
  })
}

/** Strip the origin and pathname-suffix-of-? off page.url(), leaving just the
 *  query string (with leading ?) for compact assertions. */
function search(page: Page): string {
  const url = new URL(page.url())
  return url.search
}

/** Strip the path so we can assert on path+search relative form. */
function pathAndSearch(page: Page): string {
  const url = new URL(page.url())
  return url.pathname + url.search
}

// Capture browser errors only — successful runs stay quiet.
test.beforeEach(({ page }) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
})

test('1. boot at / yields canonical URL with no params and graph view', async ({ page }) => {
  await page.goto('/')
  await loginIfNeeded(page)
  await waitForGraphReady(page)
  await waitForStoreReady(page)

  expect(search(page)).toBe('')
  const view = await page.evaluate(() => (window as any).__trakStore.view())
  expect(view).toBe('graph')
})

test('2. boot at /?scope=<workspace_root>&view=flow renders flow with scope frame', async ({
  page,
}) => {
  // Find a real root facet id by booting the app first.
  await page.goto('/')
  await loginIfNeeded(page)
  await waitForGraphReady(page)
  const rootId = await findDrillableNode(page)
  expect(rootId).toBeTruthy()

  // Now goto the deep link.
  await page.goto(`/?scope=${rootId}&view=flow`)
  await loginIfNeeded(page)
  await waitForStoreReady(page)
  // Wait for the URL to be applied to the store after boot hydration.
  await page.waitForFunction(() => (window as any).__trakStore.view() === 'flow', {
    timeout: 5000,
  })

  const state = await page.evaluate(() => {
    const s = (window as any).__trakStore
    return {
      view: s.view(),
      scopeIds: s.scope().map((f: { rootId: string | null }) => f.rootId),
    }
  })
  expect(state.view).toBe('flow')
  // First frame is the implicit workspace (rootId=null), second is the URL id.
  expect(state.scopeIds).toEqual([null, rootId])
})

test('3. boot at /?focal=<id>&view=flow sets focal and view', async ({ page }) => {
  // Use a known SRP-2 focal id from the existing screenshot test.
  const focalId = '548b7ae1-2754-4124-b240-0f803bd97f14'
  await page.goto(`/?focal=${focalId}&view=flow`)
  await loginIfNeeded(page)
  await waitForStoreReady(page)
  await page.waitForFunction(() => (window as any).__trakStore.view() === 'flow', {
    timeout: 5000,
  })

  const state = await page.evaluate(() => {
    const s = (window as any).__trakStore
    return { view: s.view(), focal: s.focal() }
  })
  expect(state.view).toBe('flow')
  expect(state.focal).toBe(focalId)
})

test('4. clicking flow view tab pushes view=flow into URL', async ({ page }) => {
  await page.goto('/')
  await loginIfNeeded(page)
  await waitForGraphReady(page)

  expect(search(page)).toBe('')
  const histBefore = await page.evaluate(() => window.history.length)

  await page
    .locator('.view-switcher')
    .getByRole('button', { name: /\bflow$/ })
    .click()
  await page.waitForFunction(() => (window as any).__trakStore.view() === 'flow', {
    timeout: 3000,
  })

  expect(search(page)).toBe('?view=flow')
  const histAfter = await page.evaluate(() => window.history.length)
  expect(histAfter).toBe(histBefore + 1)
})

test('5. browser back after view switch returns to view=graph URL', async ({ page }) => {
  await page.goto('/')
  await loginIfNeeded(page)
  await waitForGraphReady(page)

  await page
    .locator('.view-switcher')
    .getByRole('button', { name: /\bflow$/ })
    .click()
  await page.waitForFunction(() => (window as any).__trakStore.view() === 'flow', {
    timeout: 3000,
  })
  expect(search(page)).toBe('?view=flow')

  await page.goBack()
  await page.waitForFunction(() => (window as any).__trakStore.view() === 'graph', {
    timeout: 3000,
  })
  expect(search(page)).toBe('')
})

test('6. drill via Sigma click pushes scope; back returns to parent', async ({ page }) => {
  await page.goto('/')
  await loginIfNeeded(page)
  await waitForGraphReady(page)
  expect(search(page)).toBe('')
  const histBefore = await page.evaluate(() => window.history.length)

  const target = await findDrillableNode(page)
  expect(target).toBeTruthy()

  await page.evaluate((id) => {
    const sig = (window as any).__sigma
    sig.emit('clickNode', { node: id })
  }, target)
  await page.waitForFunction(
    (id) => {
      const s = (window as any).__trakStore
      return s.scope().some((f: { rootId: string | null }) => f.rootId === id)
    },
    target,
    { timeout: 5000 },
  )

  // After drill: scope must contain the target id. GraphView also sets focal
  // on every node click for the flow-view affordance, so the URL may include
  // focal=<target>; assert on the param, not the literal full URL.
  const drilled = new URL(page.url())
  expect(drilled.searchParams.get('scope')).toBe(target)
  // Drill is a primary navigation -> push.
  const histAfterDrill = await page.evaluate(() => window.history.length)
  expect(histAfterDrill).toBe(histBefore + 1)

  await page.goBack()
  await page.waitForFunction(
    () => {
      const s = (window as any).__trakStore
      return s.scope().length === 1 // only workspace
    },
    null,
    { timeout: 3000 },
  )
  // Back to workspace: no scope param.
  const back = new URL(page.url())
  expect(back.searchParams.get('scope')).toBeNull()
})

test('7. typing 5 chars in search updates q, history.length increases by at most 1', async ({
  page,
}) => {
  await page.goto('/')
  await loginIfNeeded(page)
  await waitForGraphReady(page)

  const histBefore = await page.evaluate(() => window.history.length)

  const input = page.getByPlaceholder(/search/i)
  await input.fill('') // ensure clean
  // Type one character at a time so each keystroke is its own input event.
  for (const ch of 'abcde') {
    await input.press(ch)
  }
  await page.waitForFunction(() => (window as any).__trakStore.query() === 'abcde', {
    timeout: 3000,
  })

  expect(search(page)).toBe('?q=abcde')
  const histAfter = await page.evaluate(() => window.history.length)
  // q-only changes are 'replace' so history.length should NOT grow at all.
  // The ticket allows up to 1 increase. Assert <= 1.
  expect(histAfter - histBefore).toBeLessThanOrEqual(1)
})

test('8. clicking a leaf node sets focal in URL with no history growth', async ({ page }) => {
  await page.goto('/')
  await loginIfNeeded(page)
  await waitForGraphReady(page)

  // The workspace view has only roots (all with children). Drill into a root
  // so the next graph load contains some leaves we can click.
  const root = await findDrillableNode(page)
  expect(root).toBeTruthy()
  await page.evaluate((id) => {
    const sig = (window as any).__sigma
    sig.emit('clickNode', { node: id })
  }, root)
  await waitForGraphReady(page)
  await page.waitForFunction(
    () => {
      const s = (window as any).__trakStore
      const g = s.graph()
      return Boolean(g) && g.nodes.some((n: { childCount: number }) => n.childCount === 0)
    },
    null,
    { timeout: 10000 },
  )

  const leaf = await findLeafNode(page)
  expect(leaf).toBeTruthy()

  const histBefore = await page.evaluate(() => window.history.length)

  await page.evaluate((id) => {
    const sig = (window as any).__sigma
    sig.emit('clickNode', { node: id })
  }, leaf)
  await page.waitForFunction((id) => (window as any).__trakStore.focal() === id, leaf, {
    timeout: 3000,
  })

  const url = new URL(page.url())
  expect(url.searchParams.get('focal')).toBe(leaf)
  // focal-only change is 'replace' — no new history entry.
  const histAfter = await page.evaluate(() => window.history.length)
  expect(histAfter).toBe(histBefore)
})

test('9. drill while q is non-empty: new URL has new scope, no q, no focal; back restores q', async ({
  page,
}) => {
  await page.goto('/')
  await loginIfNeeded(page)
  await waitForGraphReady(page)

  // Pick a drill target. Use a known SRP-2 facet id for focal so we don't
  // need a leaf in the workspace view (the workspace view has only roots).
  const target = await findDrillableNode(page)
  expect(target).toBeTruthy()
  const focalSeed = '548b7ae1-2754-4124-b240-0f803bd97f14' // SRP-2 from screenshot test

  // Set focal directly via the store — we are testing URL behavior, not
  // click semantics, and there are no leaves in the workspace graph.
  await page.evaluate((id) => {
    const s = (window as any).__trakStore
    s.setFocal(id)
  }, focalSeed)
  await page.waitForFunction((id) => (window as any).__trakStore.focal() === id, focalSeed, {
    timeout: 3000,
  })

  // Type a search query.
  const input = page.getByPlaceholder(/search/i)
  await input.fill('xyz')
  await page.waitForFunction(() => (window as any).__trakStore.query() === 'xyz', {
    timeout: 3000,
  })

  const beforeDrill = pathAndSearch(page)
  // beforeDrill should contain focal AND q.
  const beforeUrl = new URL(page.url())
  expect(beforeUrl.searchParams.get('q')).toBe('xyz')
  expect(beforeUrl.searchParams.get('focal')).toBe(focalSeed)

  // Drill into target via Sigma click. GraphView's handleNodeClick will set
  // focal to target then call drill. Drill (in scope-store) detects q !=
  // empty and clears q + focal as part of the same batch.
  await page.evaluate((id) => {
    const sig = (window as any).__sigma
    sig.emit('clickNode', { node: id })
  }, target)
  await page.waitForFunction(
    (id) => {
      const s = (window as any).__trakStore
      return s.scope().some((f: { rootId: string | null }) => f.rootId === id)
    },
    target,
    { timeout: 5000 },
  )

  // After drill: scope present, q and focal cleared.
  const afterDrillUrl = new URL(page.url())
  expect(afterDrillUrl.searchParams.get('scope')).toBe(target)
  expect(afterDrillUrl.searchParams.get('q')).toBeNull()
  expect(afterDrillUrl.searchParams.get('focal')).toBeNull()

  // Back: prior URL with q and focal should be restored.
  await page.goBack()
  await page.waitForFunction(() => (window as any).__trakStore.query() === 'xyz', {
    timeout: 3000,
  })
  const restored = new URL(page.url())
  expect(restored.searchParams.get('q')).toBe('xyz')
  expect(restored.searchParams.get('focal')).toBe(focalSeed)
  expect(restored.searchParams.get('scope')).toBeNull()
  // Sanity: pathAndSearch matches what we recorded before the drill.
  expect(pathAndSearch(page)).toBe(beforeDrill)
})

test('10. layout picker change updates URL with no history growth', async ({ page }) => {
  await page.goto('/')
  await loginIfNeeded(page)
  await waitForGraphReady(page)

  const histBefore = await page.evaluate(() => window.history.length)

  await page.locator('.layout-picker').selectOption('tree')
  await page.waitForFunction(
    () => (window as any).__trakStore.layout() === 'tree',
    null,
    { timeout: 3000 },
  )

  expect(search(page)).toBe('?layout=tree')
  const histAfter = await page.evaluate(() => window.history.length)
  // layout-only change is 'replace' — no new history entry.
  expect(histAfter).toBe(histBefore)
})
