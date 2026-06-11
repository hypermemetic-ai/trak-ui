// Playwright suite for dependency-first rendering (TE-6, facet 43941509).
//
// One throwaway smoke subtree drives the acceptance flow:
//   create (RPC) container S under TRAK-EXEC with children in createdAt
//   order C, B, A, D and depends_on edges B→A, C→B → reveal in the DAG →
//   the chain renders DEEP (A, B, C at successive depths) with D parallel
//   to the chain head → sibling lists (panel) order dependency-first, not
//   createdAt → ready-vs-blocked markers (A/D ready, B/C blocked) → A
//   completes (RPC + the facet_updated channel) → B flips to ready and the
//   A→B edge turns satisfied, live, no reload → the C→B edge is re-pointed
//   (unlink/link over RPC) and an in-page refresh reorders the layout
//   without a page reload → subtree deleted (zero remnants, even on
//   failure).
//
// Assumes vite on :3300 (playwright.config.ts) and trak live on :44107.

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots'
mkdirSync(SHOTS, { recursive: true })

// ─── helpers (same conventions as urgent.spec.ts) ───────────────────────────

async function boot(page: Page, path = '/dag'): Promise<void> {
  await page.goto(path)
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 2000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
  await page.waitForSelector('.dag-node', { timeout: 30000 })
}

const card = (page: Page, id: string) => page.locator(`.dag-node[data-node-id="${id}"]`)

const yOf = async (page: Page, id: string): Promise<number> => {
  const box = await card(page, id).boundingBox()
  if (!box) throw new Error(`no bounding box for card ${id}`)
  return box.y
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
const T = (s: string) => `TE6-DEP-SMOKE-${s} — safe to delete`

test('dependency order smoke: deep chain + parallel sibling → topo sibling lists → ready/blocked flips live → edge re-point reorders without reload', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
  const t = await rpcClients()

  const created: string[] = [] // delete order: children first, container last
  const create = async (title: string, parentId: string): Promise<string> => {
    let id: string | null = null
    for await (const ev of t.facet.create(title, 'TE-6 dependency-order smoke body', parentId, 'pending')) {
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
    // ── Build the smoke subtree: container S; children created in the
    //    ORDER C, B, A, D so createdAt order ≠ dependency order. ──────────
    const sId = await create(T('SCOPE'), TRAK_EXEC)
    const cId = await create(T('C'), sId)
    const bId = await create(T('B'), sId)
    const aId = await create(T('A'), sId)
    const dId = await create(T('D'), sId)
    // Chain A → B → C (B depends on A; C depends on B); D independent.
    await link(bId, aId)
    await link(cId, bId)
    console.log('[smoke] created', { sId, aId, bId, cId, dId })

    // ── Reveal in the DAG: select S (auto-reveals its ancestors), then
    //    expand it so the children dissolve into the graph. ───────────────
    await boot(page)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.evaluate((id) => (window as any).__trakStore.setSelected(id), sId)
    await expect(card(page, sId)).toBeVisible({ timeout: 15000 })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.evaluate((id) => (window as any).__trakStore.expand(id), sId)
    for (const id of [aId, bId, cId, dId]) {
      await expect(card(page, id)).toBeVisible({ timeout: 15000 })
    }
    // Edges land in a background fetch after the tree paints.
    await expect.poll(() => hasEdgeInPage(page, bId, aId), { timeout: 20000 }).toBe(true)
    await expect.poll(() => hasEdgeInPage(page, cId, bId), { timeout: 20000 }).toBe(true)

    // ── Root as scope: the header presents the Workload root as the
    //    container housing the work, with resolution counts. ──────────────
    await expect(page.locator('.dag-scope')).toBeVisible()
    await expect(page.locator('.dag-scope-title')).not.toBeEmpty()
    await expect(page.locator('.dag-scope-stats')).toContainText('blocked')

    // ── Deep layout: the chain occupies SUCCESSIVE depths (A above B
    //    above C), with D parallel to the chain head — not one wide rank. ──
    await expect
      .poll(async () => (await yOf(page, aId)) < (await yOf(page, bId)), { timeout: 10000 })
      .toBe(true)
    expect(await yOf(page, bId)).toBeLessThan(await yOf(page, cId))
    // TE-16 tall bias: loose D (no dependency edges) floats OUTSIDE the
    // chain's ranks — beside the component, or stacked below the WHOLE
    // chain inside the tight pack budget. It must never interleave into
    // the chain's vertical order as if it were ranked by a dependency.
    {
      const dBox = await card(page, dId).boundingBox()
      const bBox = await card(page, bId).boundingBox()
      const cBox = await card(page, cId).boundingBox()
      if (!dBox || !bBox || !cBox) throw new Error('missing card boxes')
      const overlapsChainColumn = dBox.x < bBox.x + bBox.width && dBox.x + dBox.width > bBox.x
      if (overlapsChainColumn) {
        // In the chain's column: above the head's rank or below the tail.
        expect(dBox.y < bBox.y || dBox.y > cBox.y + cBox.height).toBe(true)
      }
    }
    await page.screenshot({ path: `${SHOTS}/dep-order-deep-chain.png` })

    // ── Resolution order: A and D are ready/next; B and C wait. ──────────
    await expect(card(page, aId)).toHaveClass(/dep-ready/)
    await expect(card(page, dId)).toHaveClass(/dep-ready/)
    await expect(card(page, bId)).toHaveClass(/dep-blocked/)
    await expect(card(page, cId)).toHaveClass(/dep-blocked/)
    await expect(card(page, aId).locator('.dag-dep')).toBeVisible()
    // The A→B edge renders blocking while A is open.
    await expect(page.locator(`.dag-edge[data-edge-key="${aId}->${bId}"]`)).toHaveClass(
      /blocking/,
    )

    // ── Sibling lists are topological: the panel's child list for S reads
    //    A, B, C, D — NOT the createdAt order (C, B, A, D). ────────────────
    await expect(page.locator('.dag-panel-child')).toHaveCount(4)
    await expect
      .poll(() =>
        page.$$eval('.dag-panel-child', (els) => els.map((el) => el.getAttribute('data-child-id'))),
      )
      .toEqual([aId, bId, cId, dId])
    await page.screenshot({ path: `${SHOTS}/dep-order-panel-children.png` })

    // ── Live flip: complete A over RPC and forward the facet_updated
    //    through the store's channel (the same one approves use) — B turns
    //    ready and the A→B edge turns satisfied, no reload. ────────────────
    let updatedA: unknown = null
    for await (const ev of t.facet.update(aId, null, 'done', null)) {
      if (ev.type === 'facet_updated') updatedA = ev.facet
      if (ev.type === 'error') throw new Error(`facet.update failed: ${ev.message}`)
    }
    expect(updatedA).toBeTruthy()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.evaluate((f) => (window as any).__trakStore.applyFacet(f), updatedA)
    await expect(card(page, bId)).toHaveClass(/dep-ready/)
    await expect(card(page, bId)).not.toHaveClass(/dep-blocked/)
    await expect(card(page, cId)).toHaveClass(/dep-blocked/) // still waits on B
    await expect(card(page, aId)).not.toHaveClass(/dep-ready|dep-blocked/) // terminal: out of the queue
    await expect(page.locator(`.dag-edge[data-edge-key="${aId}->${bId}"]`)).toHaveClass(
      /satisfied/,
    )
    await page.screenshot({ path: `${SHOTS}/dep-order-live-flip.png` })

    // ── Reordering edges reorders the layout without reload: re-point the
    //    chain tail (C no longer depends on B; B now depends on C) and let
    //    an IN-PAGE refresh re-rank — C climbs above B. ────────────────────
    for await (const ev of t.facet.unlink(cId, 'depends_on', bId)) {
      if (ev.type === 'error') throw new Error(`facet.unlink failed: ${ev.message}`)
    }
    await link(bId, cId)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.evaluate(() => (window as any).__trakStore.refresh())
    await expect.poll(() => hasEdgeInPage(page, bId, cId), { timeout: 20000 }).toBe(true)
    await expect.poll(() => hasEdgeInPage(page, cId, bId), { timeout: 20000 }).toBe(false)
    await expect
      .poll(async () => (await yOf(page, cId)) < (await yOf(page, bId)), { timeout: 10000 })
      .toBe(true)
    // The ready/blocked derivation follows the new topology too.
    await expect(card(page, cId)).toHaveClass(/dep-ready/)
    await expect(card(page, bId)).toHaveClass(/dep-blocked/)
    await page.screenshot({ path: `${SHOTS}/dep-order-edge-repoint.png` })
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
