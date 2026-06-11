// Playwright check for DAG flow direction (TE-9, facet 6f84b035).
//
// Vertical flow reads top-to-bottom as EXECUTION order everywhere a DAG
// renders: dependency roots (the work you start with) at the TOP, dependents
// below their prerequisites, the completed frontier at the BOTTOM.
//
// One throwaway smoke chain drives both surfaces:
//   create (RPC) scope S under TRAK-EXEC with children A, B, C and
//   depends_on edges B→A, C→B (A ← B ← C) → the DOSSIER's embedded
//   execution DAG renders A above B above C → the /dag CANVAS renders
//   A above B above C → screenshots to /tmp/te9-*.png → subtree deleted
//   (zero remnants, even on failure).
//
// Assumes vite on :3300 (playwright.config.ts) and trak live on :44107.

import { test, expect, type Page } from '@playwright/test'

// ─── helpers (same conventions as dep-order.spec.ts / dossier.spec.ts) ──────

async function boot(page: Page, path: string): Promise<void> {
  await page.goto(path)
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 2000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
}

/** Wait until the store's edge list contains (from --depends_on--> to). */
const hasEdgeInPage = (page: Page, fromId: string, toId: string): Promise<boolean> =>
  page.evaluate(
    ([f, t]) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ((window as any).__trakStore.edges() as { fromId: string; toId: string; kind: string }[]).some(
        (e) => e.fromId === f && e.toId === t && e.kind === 'depends_on',
      ),
    [fromId, toId],
  )

const topOf = async (page: Page, selector: string): Promise<number> => {
  const box = await page.locator(selector).boundingBox()
  if (!box) throw new Error(`no bounding box for ${selector}`)
  return box.y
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
  return {
    rpc,
    facet: createFacetClient(rpc),
    done: () => rpc.disconnect(),
  }
}

// ─── the smoke lifecycle ─────────────────────────────────────────────────────

const TRAK_EXEC = '47d963e8-a4ab-4efc-a80b-543b2630c21b'
const T = (s: string) => `TE9-FLOW-SMOKE-${s} — safe to delete`

test('DAG flow direction: chain A ← B ← C reads A top, B middle, C bottom in the dossier DAG and the canvas', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
  const t = await rpcClients()

  const created: string[] = [] // delete order: children first, container last
  const create = async (title: string, parentId: string): Promise<string> => {
    let id: string | null = null
    for await (const ev of t.facet.create(title, 'TE-9 flow-direction smoke body', parentId, 'pending')) {
      if (ev.type === 'facet_created') id = ev.facet.id
    }
    if (!id) throw new Error(`facet.create returned no id for ${title}`)
    created.unshift(id)
    return id
  }
  const link = async (fromId: string, toId: string): Promise<void> => {
    for await (const ev of t.facet.link(fromId, 'depends_on', toId)) {
      if (ev.type === 'error') throw new Error(`facet.link failed: ${ev.message}`)
    }
  }

  try {
    // ── Build the smoke chain: scope S; children created in the ORDER
    //    C, B, A so createdAt order alone can't fake the assertion. ────────
    const sId = await create(T('SCOPE'), TRAK_EXEC)
    const cId = await create(T('C'), sId)
    const bId = await create(T('B'), sId)
    const aId = await create(T('A'), sId)
    await link(bId, aId) // B depends_on A
    await link(cId, bId) // C depends_on B
    console.log('[smoke] created', { sId, aId, bId, cId })

    // ── Surface 1: the dossier's embedded execution DAG ──────────────────
    await boot(page, `/f/${sId}`)
    await page.waitForSelector('.dossier-title', { timeout: 30000 })
    const dagNode = (id: string): string => `.dossier-dag [data-dag-node="${id}"]`
    for (const id of [aId, bId, cId]) {
      await expect(page.locator(dagNode(id))).toBeVisible({ timeout: 15000 })
    }
    // The layout only ranks once the background edge fetch lands.
    await expect.poll(() => hasEdgeInPage(page, bId, aId), { timeout: 20000 }).toBe(true)
    await expect.poll(() => hasEdgeInPage(page, cId, bId), { timeout: 20000 }).toBe(true)
    await expect(
      page.locator(
        `.dossier-dag [data-edge-kind="depends_on"][data-edge-from="${bId}"][data-edge-to="${aId}"]`,
      ),
    ).toHaveCount(1)

    // Execution order, top to bottom: A (start) above B above C (end).
    await expect
      .poll(async () => (await topOf(page, dagNode(aId))) < (await topOf(page, dagNode(bId))), {
        timeout: 10000,
      })
      .toBe(true)
    expect(await topOf(page, dagNode(bId))).toBeLessThan(await topOf(page, dagNode(cId)))
    await page.locator('.dossier-dag-panel').screenshot({ path: '/tmp/te9-dossier-dag.png' })

    // ── Surface 2: the /dag canvas ────────────────────────────────────────
    await boot(page, '/dag')
    await page.waitForSelector('.dag-node', { timeout: 30000 })
    const card = (id: string): string => `.dag-node[data-node-id="${id}"]`
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.evaluate((id) => (window as any).__trakStore.setSelected(id), sId)
    await expect(page.locator(card(sId))).toBeVisible({ timeout: 15000 })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.evaluate((id) => (window as any).__trakStore.expand(id), sId)
    for (const id of [aId, bId, cId]) {
      await expect(page.locator(card(id))).toBeVisible({ timeout: 15000 })
    }
    await expect.poll(() => hasEdgeInPage(page, bId, aId), { timeout: 20000 }).toBe(true)
    await expect.poll(() => hasEdgeInPage(page, cId, bId), { timeout: 20000 }).toBe(true)

    // Same reading: A (start) above B above C (end).
    await expect
      .poll(async () => (await topOf(page, card(aId))) < (await topOf(page, card(bId))), {
        timeout: 10000,
      })
      .toBe(true)
    expect(await topOf(page, card(bId))).toBeLessThan(await topOf(page, card(cId)))
    await page.locator(card(bId)).scrollIntoViewIfNeeded()
    // Clip to the chain so the flow direction is legible in the artifact.
    const boxes = await Promise.all(
      [aId, bId, cId].map(async (id) => (await page.locator(card(id)).boundingBox())!),
    )
    const x0 = Math.min(...boxes.map((b) => b.x)) - 60
    const y0 = Math.min(...boxes.map((b) => b.y)) - 40
    const x1 = Math.max(...boxes.map((b) => b.x + b.width)) + 60
    const y1 = Math.max(...boxes.map((b) => b.y + b.height)) + 40
    await page.screenshot({
      path: '/tmp/te9-canvas.png',
      clip: { x: Math.max(0, x0), y: Math.max(0, y0), width: x1 - x0, height: y1 - y0 },
    })
  } finally {
    // Delete the throwaway subtree regardless of outcome (children first),
    // then prove zero remnants: none of the ids resolve anymore.
    const leftovers: string[] = []
    for (const id of created) {
      try {
        for await (const ev of t.facet.delete(id)) {
          if (ev.type === 'facet_deleted') console.log('[smoke] deleted', ev.id)
        }
      } catch (err) {
        console.log('[smoke] delete failed for', id, err)
      }
      let gone = true
      for await (const ev of t.facet.get(id)) {
        if (ev.type === 'facet_detail') gone = false
      }
      if (!gone) leftovers.push(id)
    }
    console.log('[smoke] zero remnants:', leftovers.length === 0)
    t.done()
    if (leftovers.length > 0) {
      throw new Error(`smoke facets still resolve after delete: ${leftovers.join(', ')}`)
    }
  }
})
