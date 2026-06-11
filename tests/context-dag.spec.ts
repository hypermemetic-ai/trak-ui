// Playwright journey for the Context section (TE-10, facet 5a795edd).
//
// Every non-root dossier shows the PARENT's execution DAG — the current
// facet among its siblings with their interdependencies — with an
// unmistakable you-are-here marker (accent ring + badge) on the current
// node. Clicking a sibling navigates to that sibling's dossier (the marker
// moves with you); the parent's title above the DAG ascends to the parent.
// Roots skip the section entirely.
//
// One throwaway smoke chain drives it (same shape as dag-flow.spec.ts):
//   scope S under TRAK-EXEC with children A, B, C and depends_on edges
//   B→A, C→B. Journey: /f/A → Context shows S's DAG, marker on A, TE-9
//   flow (A above B above C) → click sibling B → URL + marker move →
//   click the parent title → land on S's dossier (whose own Context is
//   TRAK-EXEC's DAG, marker on S) → the root dossier has NO Context.
//   Subtree deleted in finally with zero-remnants proof.
//
// Assumes vite on :3300 (playwright.config.ts) and trak live on :44107.

import { test, expect, type Page } from '@playwright/test'

// ─── helpers (same conventions as dag-flow.spec.ts / dossier.spec.ts) ───────

async function boot(page: Page, path: string): Promise<void> {
  await page.goto(path)
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 2000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
  await page.waitForSelector('.dossier-title', { timeout: 30000 })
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

const ctxNode = (page: Page, id: string) =>
  page.locator(`.dossier-ctx-dag [data-ctx-node="${id}"]`)
const hereMarker = (page: Page, id: string) =>
  page.locator(`.dossier-ctx-dag [data-ctx-node="${id}"].dossier-you-are-here`)

const topOf = async (page: Page, id: string): Promise<number> => {
  const box = await ctxNode(page, id).boundingBox()
  if (!box) throw new Error(`no bounding box for context node ${id}`)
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
const T = (s: string) => `TE10-CTX-SMOKE-${s} — safe to delete`

test('Context section: parent DAG + you-are-here on every non-root dossier; sibling click and parent ascent navigate; roots skip it', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
  const t = await rpcClients()

  const created: string[] = [] // delete order: children first, container last
  const create = async (title: string, parentId: string): Promise<string> => {
    let id: string | null = null
    for await (const ev of t.facet.create(title, 'TE-10 context smoke body', parentId, 'pending')) {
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
    // ── Build the smoke chain (children created C, B, A so createdAt order
    //    alone can't fake the TE-9 ranking assertion). ─────────────────────
    const sId = await create(T('SCOPE'), TRAK_EXEC)
    const cId = await create(T('C'), sId)
    const bId = await create(T('B'), sId)
    const aId = await create(T('A'), sId)
    await link(bId, aId) // B depends_on A
    await link(cId, bId) // C depends_on B
    console.log('[smoke] created', { sId, aId, bId, cId })

    // ── 1. a leaf ticket's dossier shows the PARENT's execution DAG ──────
    await boot(page, `/f/${aId}`)
    const section = page.locator('#dossier-sec-context')
    await expect(section).toBeVisible()
    // Sticky-tab anchor: the toc carries a Context tab.
    await expect(page.locator('.dossier-toc button', { hasText: 'Context' })).toBeVisible()
    // The parent's title sits above the DAG.
    const parentBtn = section.locator(`[data-ctx-parent="${sId}"]`)
    await expect(parentBtn).toBeVisible()
    await expect(parentBtn).toContainText('TE10-CTX-SMOKE-SCOPE')
    // The full sibling cohort renders.
    for (const id of [aId, bId, cId]) {
      await expect(ctxNode(page, id)).toBeVisible({ timeout: 15000 })
    }

    // ── 2. the you-are-here marker is on A — ring + badge, exactly one ───
    await expect(hereMarker(page, aId)).toHaveCount(1)
    await expect(hereMarker(page, aId).locator('.dossier-here-ring')).toBeVisible()
    await expect(hereMarker(page, aId).locator('.dossier-here-pill')).toBeVisible()
    await expect(hereMarker(page, aId).locator('.dossier-here-pill text')).toHaveText(
      'YOU ARE HERE',
    )
    await expect(page.locator('.dossier-ctx-dag .dossier-you-are-here')).toHaveCount(1)

    // ── 3. sibling interdependencies render, TE-9 flow preserved ─────────
    await expect.poll(() => hasEdgeInPage(page, bId, aId), { timeout: 20000 }).toBe(true)
    await expect.poll(() => hasEdgeInPage(page, cId, bId), { timeout: 20000 }).toBe(true)
    await expect(
      page.locator(
        `.dossier-ctx-dag [data-edge-kind="depends_on"][data-edge-from="${bId}"][data-edge-to="${aId}"]`,
      ),
    ).toHaveCount(1)
    // Execution order top-to-bottom: A (start) above B above C (end).
    await expect
      .poll(async () => (await topOf(page, aId)) < (await topOf(page, bId)), { timeout: 10000 })
      .toBe(true)
    expect(await topOf(page, bId)).toBeLessThan(await topOf(page, cId))
    await section.screenshot({ path: '/tmp/te10-context-dag.png' })
    await page.screenshot({ path: '/tmp/te10-leaf-dossier.png', fullPage: true })

    // ── 4. clicking a sibling navigates; the marker moves with you ───────
    await ctxNode(page, bId).click()
    await expect(page.locator('.dossier-title')).toContainText('TE10-CTX-SMOKE-B')
    expect(new URL(page.url()).pathname).toBe(`/f/${bId}`)
    await expect(hereMarker(page, bId)).toHaveCount(1)
    await expect(hereMarker(page, aId)).toHaveCount(0)
    await expect(page.locator('.dossier-ctx-dag .dossier-you-are-here')).toHaveCount(1)
    await page.locator('#dossier-sec-context').screenshot({ path: '/tmp/te10-marker-moved.png' })

    // ── 5. the parent title ascends to the parent's dossier ──────────────
    await page.locator(`#dossier-sec-context [data-ctx-parent="${sId}"]`).click()
    await expect(page.locator('.dossier-title')).toContainText('TE10-CTX-SMOKE-SCOPE')
    expect(new URL(page.url()).pathname).toBe(`/f/${sId}`)
    // The parent's own Context is one level up (TRAK-EXEC, read-only):
    // marker on S, parent button targets TRAK-EXEC.
    await expect(hereMarker(page, sId)).toHaveCount(1)
    await expect(
      page.locator(`#dossier-sec-context [data-ctx-parent="${TRAK_EXEC}"]`),
    ).toBeVisible()

    // ── 6. the root dossier skips the section entirely ───────────────────
    await page.goto('/')
    await page.waitForSelector('.dossier-title', { timeout: 30000 })
    await expect(page.locator('.dossier-title')).toContainText('Workload')
    await expect(page.locator('#dossier-sec-context')).toHaveCount(0)
    await expect(page.locator('.dossier-toc button', { hasText: 'Context' })).toHaveCount(0)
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
