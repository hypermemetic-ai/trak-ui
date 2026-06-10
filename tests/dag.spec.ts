// Playwright suite for the single-view Workload execution DAG.
//
// Covers the eight acceptance flows of the dag-ui rebuild (TE-1), updated
// for the flat dissolve layout (expansion melts a facet's boundary and its
// children join the global mermaid-style graph):
//   1. login → DAG with Workload's children as top-level, status-colored nodes
//   2. expand ZERO-TO-100 → children dissolve into the graph, layout reflows
//   3. expand a child within it → grandchildren join too (recursive)
//   4. collapse the outer parent → the whole subtree folds back into it
//   5. cross-parent depends_on edge (PARITY's CRED-SINK → USERS-TENANTS' UT-4)
//   6. click a node body → its DOSSIER (TE-8); ?sel deep link → side panel
//   7. smoke lifecycle: note + machine-request (dossier) + archive (panel)
//      through the REAL UI
//   8. deep link (/dag?sel + ?open) restores the exact working set
//
// The canvas lives at /dag since TE-8 made the dossier the default at "/".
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

/** Find a loaded facet id by title prefix via the test-hook store. */
async function idByTitle(page: Page, prefix: string): Promise<string> {
  const id = await page.evaluate((p) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const store = (window as any).__trakStore
    const idx = store?.index?.()
    if (!idx) return null
    for (const n of idx.byId.values()) {
      if (n.title.startsWith(p)) return n.id
    }
    return null
  }, prefix)
  if (!id) throw new Error(`facet titled "${prefix}…" not loaded`)
  return id
}

const card = (page: Page, id: string) => page.locator(`.dag-node[data-node-id="${id}"]`)

/** Ids of the visible direct children of a node (dissolved into the graph). */
async function childIds(page: Page, id: string): Promise<string[]> {
  return page.evaluate((pid) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const store = (window as any).__trakStore
    const idx = store.index()
    const out: string[] = []
    for (const n of idx.byId.values()) if (n.parentId === pid) out.push(n.id)
    return out.filter((cid) => store.visible().has(cid))
  }, id)
}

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

// ─── flows 1–4: tree, boxes, reflow ─────────────────────────────────────────

test('flows 1-4: login lands on the DAG; dissolve expansion is recursive and collapsible', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))

  // Flow 1 — fresh login (no stored token in a fresh context).
  await boot(page)
  await expect(page.locator('.dag-node', { hasText: 'ZERO-TO-100' })).toBeVisible()
  await expect(page.locator('.dag-node', { hasText: 'USERS-TENANTS' })).toBeVisible()
  await expect(page.locator('.dag-node', { hasText: 'TRAK-EXEC' })).toBeVisible()
  // Statuses arrive as st-* classes carrying the color custom property.
  expect(
    await page.locator('.dag-root-row > .dag-node[class*="st-"]').count(),
  ).toBeGreaterThan(0)
  // The Workload root itself does NOT render as a node; other top-level
  // roots (e.g. the old workspace roots) don't either.
  const rootId = await page.evaluate(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    () => (window as any).__trakStore.rootId() as string,
  )
  await expect(card(page, rootId)).toHaveCount(0)
  await page.screenshot({ path: `${SHOTS}/dag-flow1-login-dag.png` })

  // Flow 2 — expand ZERO-TO-100: its children DISSOLVE into the graph as
  // cards, tied to the parent by containment edges. The stable layout only
  // guarantees zero drift between EXPANDS — the background edge stream may
  // still re-rank a cluster — so settle the edges before measuring.
  const z2h = await idByTitle(page, 'ZERO-TO-100')
  const te = await idByTitle(page, 'TRAK-EXEC')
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
  // Layout-space position (boundingBox would smuggle in viewport shifts —
  // the open strip appearing above the canvas pushes everything down).
  const layoutPos = (id: string) =>
    page.evaluate((nid) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const p = (window as any).__dagLayout().nodes.get(nid)
      return p ? { x: p.rel.x, y: p.rel.y } : null
    }, id)
  const before = await layoutPos(te)
  await card(page, z2h).locator('.dag-kids').click()

  await expect(card(page, z2h).locator('.dag-kids')).toHaveClass(/open/)
  const kids = await childIds(page, z2h)
  expect(kids.length).toBeGreaterThan(3)
  for (const kid of kids) await expect(card(page, kid)).toBeVisible()
  // At least one containment edge ties the parent to a child.
  expect(
    await page.locator(`[data-edge-key^="contain:${z2h}->"]`).count(),
  ).toBeGreaterThan(0)
  // Entry animation present on a freshly dissolved card.
  const anim = await card(page, kids[0]!).evaluate((el) => getComputedStyle(el).animationName)
  expect(anim).toContain('dag-pop')
  // Stable layout: the children insert LOCALLY — an unrelated sibling card
  // does NOT move (the old global-reshuffle behavior is gone).
  await page.waitForTimeout(450) // let the FLIP transition settle
  const after = await layoutPos(te)
  expect(Math.abs(after!.x - before!.x)).toBeLessThan(1)
  expect(Math.abs(after!.y - before!.y)).toBeLessThan(1)
  await page.mouse.move(0, 760) // un-hover so the shot shows no halos
  await page.waitForTimeout(200)
  await page.screenshot({ path: `${SHOTS}/dag-flow2-expand-z2h.png` })

  // Flow 3 — expand UMB inside the dissolved ZERO-TO-100: grandchildren
  // join the graph too (recursive dissolve).
  const umb = await idByTitle(page, 'UMB')
  await card(page, umb).locator('.dag-kids').click()
  await expect(card(page, umb).locator('.dag-kids')).toHaveClass(/open/)
  const grandkids = await childIds(page, umb)
  expect(grandkids.length).toBeGreaterThan(0)
  await expect(card(page, grandkids[0]!)).toBeVisible()
  // The open strip tracks both dissolved parents.
  await expect(page.locator('.dag-open-strip .dag-open-chip')).toHaveCount(2)
  await page.waitForTimeout(450)
  await page.mouse.move(0, 760)
  await page.waitForTimeout(200)
  await page.screenshot({ path: `${SHOTS}/dag-flow3-nested-dissolve.png` })
  // URL carries the expansion state.
  expect(new URL(page.url()).searchParams.get('open')).toBe(`${z2h},${umb}`)

  // Flow 4 — collapsing the OUTER parent folds the whole subtree back in.
  await card(page, z2h).locator('.dag-kids').click()
  await expect(card(page, kids[0]!)).toHaveCount(0)
  await expect(card(page, grandkids[0]!)).toHaveCount(0)
  await expect(card(page, z2h)).toBeVisible() // back to a collapsed card
  await expect(card(page, z2h).locator('.dag-kids')).not.toHaveClass(/open/)
  // The nested expansion does NOT linger in the URL.
  expect(new URL(page.url()).searchParams.get('open')).toBeNull()
  await page.waitForTimeout(450)
  await page.mouse.move(0, 760)
  await page.waitForTimeout(200)
  await page.screenshot({ path: `${SHOTS}/dag-flow4-collapsed.png` })
})

// ─── flow 5: cross-box depends_on edge ──────────────────────────────────────

test('flow 5: depends_on edge renders across dissolved parents (CRED-SINK → UT-4)', async ({
  page,
}) => {
  await boot(page)

  let credSink: string, ut4: string, parity: string, usersTenants: string
  try {
    parity = await idByTitle(page, 'PARITY')
    usersTenants = await idByTitle(page, 'USERS-TENANTS')
  } catch {
    test.skip(true, 'PARITY / USERS-TENANTS not in the Workload tree yet')
    return
  }

  // Dissolve both feature epics so CRED-SINK and UT-4 are visible.
  await card(page, parity).locator('.dag-kids').click()
  await expect(card(page, parity).locator('.dag-kids')).toHaveClass(/open/)
  await card(page, usersTenants).locator('.dag-kids').click()
  await expect(card(page, usersTenants).locator('.dag-kids')).toHaveClass(/open/)

  try {
    credSink = await idByTitle(page, 'CRED-SINK —')
    ut4 = await idByTitle(page, 'UT-4')
  } catch {
    test.skip(true, 'CRED-SINK / UT-4 not in the restructure yet')
    return
  }

  // UT-4 depends_on CRED-SINK -> upstream is CRED-SINK. Edges load in the
  // background after the tree paints; allow time.
  const edge = page.locator(`[data-edge-key="${credSink}->${ut4}"]`)
  await expect(edge).toHaveCount(1, { timeout: 30000 })
  // Both endpoints pending -> upstream not done -> blocking style.
  await expect(edge).toHaveClass(/blocking/)

  // Hovering the upstream node highlights the dependency neighborhood
  // ADDITIVELY: the downstream card gets a halo, an unrelated card keeps
  // its full opacity (nothing ever dims).
  await card(page, credSink).hover()
  await expect(card(page, ut4)).toHaveClass(/halo/)
  const unrelated = await idByTitle(page, 'TRAK-EXEC')
  await expect(card(page, unrelated)).not.toHaveClass(/dim|halo/)
  expect(
    await card(page, unrelated).evaluate((el) => getComputedStyle(el).opacity),
  ).toBe('1')
  await page.waitForTimeout(350)
  await page.screenshot({ path: `${SHOTS}/dag-flow5-cross-box-edge.png` })
})

// ─── flow 6: node click → dossier (TE-8 cross-link) ─────────────────────────

test('flow 6: clicking a node body opens its dossier; back returns to the canvas', async ({
  page,
}) => {
  await boot(page)
  const te = await idByTitle(page, 'TRAK-EXEC')
  await card(page, te).click()

  // The dossier IS the document page now: breadcrumbs, title, body markdown.
  const doc = page.locator('.dossier-doc')
  await expect(doc).toBeVisible()
  expect(new URL(page.url()).pathname).toBe(`/f/${te}`)
  await expect(doc.locator('.dossier-title')).toContainText('TRAK-EXEC')
  await expect(doc.locator('.markdown-body').first()).toBeVisible()
  await expect(doc.locator('.dossier-crumbs')).toContainText('Workload')
  // TE-5 affordances live in the header chip row.
  await expect(doc.locator('.dossier-machine-toggle')).toBeVisible()
  await expect(doc.locator('.dossier-urgent-toggle')).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/dag-flow6-dossier.png` })

  // The descent was a history push — back returns to the canvas.
  await page.goBack()
  expect(new URL(page.url()).pathname).toBe('/dag')
  await expect(card(page, te)).toBeVisible()

  // The ?sel side panel remains the canvas's deep-linkable detail surface.
  await page.goto(`/dag?sel=${te}`)
  await page.waitForSelector('.dag-node', { timeout: 30000 })
  const panel = page.locator('.dag-panel')
  await expect(panel).toBeVisible()
  await expect(panel.locator('.dag-panel-title')).toContainText('TRAK-EXEC')
  await expect(panel.locator('.markdown-body').first()).toBeVisible()
  await expect(panel.locator('.dag-panel-crumb')).toContainText('Workload')
  await page.screenshot({ path: `${SHOTS}/dag-flow6-panel.png` })
})

// ─── flow 7: smoke lifecycle through the real UI ───────────────────────────
//
// The ONE authorized write sequence: create a throwaway facet over RPC, then
// through the real UI add a note, toggle machine-request on/off, archive —
// verifying each over RPC — and finally DELETE it. No other facet is touched.

const SMOKE_TITLE = 'DAG-UI-SMOKE — safe to delete'
const TRAK_ROOT_FALLBACK = 'dcbc4bdf-331c-4b76-baa2-1bf815f5b373'

test('flow 7: smoke facet — note + machine-request + archive via the UI', async ({
  page,
}) => {
  const t = await rpcClients()

  // Discover the Workload root over RPC (same contract as the app). The
  // smoke facet must live under it to be reachable in the DAG.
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
  const parent = workloadRoot ?? TRAK_ROOT_FALLBACK
  if (!workloadRoot) {
    console.log('[smoke] Workload root absent; smoke facet would be invisible in the DAG')
  }

  let smokeId: string | null = null
  for await (const ev of t.facet.create(SMOKE_TITLE, 'smoke body — *markdown*', parent, 'pending')) {
    if (ev.type === 'facet_created') smokeId = ev.facet.id
  }
  expect(smokeId).toBeTruthy()
  console.log('[smoke] created', smokeId, 'under', parent)

  try {
    test.skip(!workloadRoot, 'no Workload root — cannot drive the smoke facet via the DAG')

    await boot(page)
    // Manual refresh pulls the just-created facet into the tree.
    await page.locator('.dag-refresh').click()
    await expect(card(page, smokeId!)).toBeVisible({ timeout: 20000 })

    // Clicking the card opens its DOSSIER (TE-8 — the primary document page).
    await card(page, smokeId!).click()
    const doc = page.locator('.dossier-doc')
    await expect(doc.locator('.dossier-title')).toContainText('DAG-UI-SMOKE')

    // 7a — add a note through the dossier's discuss-backed notes thread.
    await doc.locator('.dag-note-compose textarea').fill('smoke note from the dag UI')
    await doc.getByRole('button', { name: 'add note' }).click()
    await expect(doc.locator('.dag-note')).toHaveCount(1, { timeout: 10000 })
    // Verify over RPC.
    let total = -1
    for await (const ev of t.discuss.list(smokeId!, null, null)) {
      if (ev.type === 'comment_list') total = ev.total
    }
    expect(total).toBe(1)
    console.log('[smoke] note verified over RPC')

    // 7b — machine-request ON via the dossier header chip (TE-5 affordance).
    await doc.locator('.dossier-machine-toggle').click()
    await expect(doc.locator('.dossier-machine-toggle')).toHaveClass(/\bon\b/)
    await expect
      .poll(async () => {
        for await (const ev of t.facet.get(smokeId!)) {
          if (ev.type === 'facet_detail')
            return (ev.facet.meta as Record<string, unknown>)['machineRequest'] === true
        }
        return null
      })
      .toBe(true)
    await page.screenshot({ path: `${SHOTS}/dag-flow7-smoke-machine-on.png` })

    // "view on canvas" jumps to the DAG focused (selected) on the node —
    // the ⚙ badge shows on the card, the note-count badge carries the note,
    // and the ?sel side panel is open on it.
    await doc.locator('.dossier-open-canvas').click()
    expect(new URL(page.url()).pathname).toBe('/dag')
    expect(new URL(page.url()).searchParams.get('sel')).toBe(smokeId)
    await expect(card(page, smokeId!)).toBeVisible({ timeout: 15000 })
    await expect(card(page, smokeId!)).toHaveClass(/selected/)
    await expect(card(page, smokeId!).locator('.dag-machine.on')).toBeVisible()
    await expect(card(page, smokeId!).locator('.dag-notes')).toContainText('1')
    const panel = page.locator('.dag-panel')
    await expect(panel.locator('.dag-panel-title')).toContainText('DAG-UI-SMOKE')

    // 7c — machine-request OFF again, via the panel switch (both surfaces
    // drive the same write path).
    await panel.locator('.dag-machine-row input').uncheck()
    await expect
      .poll(async () => {
        for await (const ev of t.facet.get(smokeId!)) {
          if (ev.type === 'facet_detail')
            return (ev.facet.meta as Record<string, unknown>)['machineRequest'] === true
        }
        return null
      })
      .toBe(false)
    console.log('[smoke] machine-request on/off verified over RPC')

    // 7d — archive via the panel (with confirm); the node leaves the canvas.
    await panel.locator('.dag-archive-btn').click()
    await panel.getByRole('button', { name: 'confirm archive' }).click()
    await expect
      .poll(async () => {
        for await (const ev of t.facet.get(smokeId!)) {
          if (ev.type === 'facet_detail') return ev.facet.status
        }
        return null
      })
      .toBe('archived')
    await expect(card(page, smokeId!)).toHaveCount(0)
    console.log('[smoke] archive verified over RPC; node hidden')

    // "show archived" reveals it dimmed.
    await page.locator('.dag-show-archived input').check()
    await expect(card(page, smokeId!)).toBeVisible()
    await expect(card(page, smokeId!)).toHaveClass(/archived/)
    await page.screenshot({ path: `${SHOTS}/dag-flow7-smoke-archived-dimmed.png` })
  } finally {
    // Delete the throwaway facet regardless of outcome.
    if (smokeId) {
      for await (const ev of t.facet.delete(smokeId)) {
        if (ev.type === 'facet_deleted') console.log('[smoke] deleted', ev.id)
      }
    }
    t.done()
  }
})

// ─── flow 8: deep link restores the working set ─────────────────────────────

test('flow 8: ?sel + ?open deep link reproduces the exact working set', async ({
  page,
}) => {
  // First boot to learn ids (and to seed auth for the deep-link navigation).
  await boot(page)
  const z2h = await idByTitle(page, 'ZERO-TO-100')
  const umb = await idByTitle(page, 'UMB')
  const te = await idByTitle(page, 'TRAK-EXEC')

  await page.goto(`/dag?sel=${te}&open=${z2h},${umb}`)
  await page.waitForSelector('.dag-node', { timeout: 30000 })

  // Expansion state restored — both parents re-dissolve exactly.
  await expect(card(page, z2h).locator('.dag-kids')).toHaveClass(/open/)
  await expect(card(page, umb).locator('.dag-kids')).toHaveClass(/open/)
  const restored = await childIds(page, umb)
  expect(restored.length).toBeGreaterThan(0)
  await expect(card(page, restored[0]!)).toBeVisible()
  // Selection restored — panel open on TRAK-EXEC, node highlighted.
  await expect(page.locator('.dag-panel-title')).toContainText('TRAK-EXEC')
  await expect(card(page, te)).toHaveClass(/selected/)
  await page.screenshot({ path: `${SHOTS}/dag-flow8-deep-link.png` })

  // Legacy routes redirect to the canvas (their old home was "/", which is
  // the dossier now) with best-effort sel mapping.
  await page.goto(`/b/${te}`)
  await page.waitForSelector('.dag-node', { timeout: 30000 })
  expect(new URL(page.url()).pathname).toBe('/dag')
  expect(new URL(page.url()).searchParams.get('sel')).toBe(te)
  await expect(page.locator('.dag-panel-title')).toContainText('TRAK-EXEC')

  // /inbox is a REAL destination again (inbox re-add) — it stays put and
  // renders the approval inbox instead of redirecting home.
  await page.goto('/inbox')
  await page.waitForSelector('.inbox-view', { timeout: 30000 })
  expect(new URL(page.url()).pathname).toBe('/inbox')
})
