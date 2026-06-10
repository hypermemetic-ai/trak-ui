// Playwright journey for the Dossier — the primary destination (TE-8, the
// bake-off winner officially adopted).
//
// The journey:
//   land on `/` → the WORKLOAD dossier renders (header, subtree progress
//   bar, embedded Execution DAG, sub-issues) → descend via the embedded DAG
//   into a scope → the facet BODY renders with a mermaid block as inline
//   SVG → TE-6 semantics inside the dossier (topo-ordered sub-issues,
//   live ▸/⊘ markers, a depends_on edge in the embedded DAG) → toggle
//   urgent in the header chip row → the inbox badge's urgent count updates
//   live → a Dependencies ref-click navigates → reload the deep link →
//   the same dossier.
//
// Mutations ride on ONE throwaway smoke subtree (parent + two children with
// a depends_on edge BETWEEN them — no real facet is linked or written),
// created over RPC and deleted in `finally` with zero-remnants proof.
//
// Assumes vite on :3300 (playwright.config.ts) and trak live on :44107.

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots'
mkdirSync(SHOTS, { recursive: true })

// ─── helpers ────────────────────────────────────────────────────────────────

/** Boot on "/" — the DEFAULT destination is the Workload dossier now. */
async function boot(page: Page, path = '/'): Promise<void> {
  await page.goto(path)
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 2000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
  // The title only renders once the Workload tree is loaded — the bare
  // .dossier-doc shell appears earlier (during root discovery).
  await page.waitForSelector('.dossier-title', { timeout: 30000 })
}

/** Wait for the background depends_on edge fetch to land. */
async function edgesLoaded(page: Page): Promise<void> {
  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const s = (window as any).__trakStore
          return s && !s.edgesLoading() && s.edges().length > 0
        }),
      { timeout: 30000 },
    )
    .toBe(true)
}

const dagNode = (page: Page, id: string) =>
  page.locator(`.dossier-dag [data-dag-node="${id}"]`)
const subRow = (page: Page, id: string) =>
  page.locator(`.dossier-sub-row[data-sub-id="${id}"]`)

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

// ─── the journey ─────────────────────────────────────────────────────────────

const SMOKE_TITLE = 'TE8-DOSSIER-SMOKE — safe to delete'
const SMOKE_BODY = [
  '# TE8 dossier smoke',
  '',
  'A *markdown* body with a diagram:',
  '',
  '```mermaid',
  'graph TD',
  '  A[plan] --> B[ship]',
  '```',
].join('\n')

test('dossier journey: / → Workload dossier → descend → mermaid body → urgent toggle → dep ref → deep-link reload', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
  const t = await rpcClients()

  // Discover the Workload root over RPC (same contract as the app).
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
  test.skip(!workloadRoot, 'no Workload root — the dossier has nothing to document')

  // Smoke subtree: parent (mermaid body) + two children with C2 depends_on
  // C1 — every edge and write stays INSIDE the throwaway subtree.
  let smokeId: string | null = null
  let c1: string | null = null
  let c2: string | null = null
  const create = async (
    title: string,
    body: string | null,
    parent: string,
  ): Promise<string> => {
    let id: string | null = null
    for await (const ev of t.facet.create(title, body, parent, 'pending')) {
      if (ev.type === 'facet_created') id = ev.facet.id
    }
    if (!id) throw new Error(`facet.create yielded no id for ${title}`)
    return id
  }

  try {
    smokeId = await create(SMOKE_TITLE, SMOKE_BODY, workloadRoot!)
    // C2 is created FIRST so plain createdAt order would put it before C1 —
    // the topo assertion below is only satisfied by dependency-first order.
    c2 = await create('TE8-DOSSIER-C2 — safe to delete', 'second step', smokeId)
    c1 = await create('TE8-DOSSIER-C1 — safe to delete', 'first step', smokeId)
    for await (const ev of t.facet.link(c2, 'depends_on', c1)) {
      if (ev.type === 'error') throw new Error(`facet.link failed: ${ev.message}`)
    }
    console.log('[smoke] created', smokeId, c1, c2, 'under the Workload root')

    // ── 1. land on "/" → the Workload dossier ───────────────────────────
    await boot(page)
    expect(new URL(page.url()).pathname).toBe('/')
    const doc = page.locator('.dossier-doc')
    await expect(doc.locator('.dossier-title')).toContainText('Workload')
    await expect(doc.locator('.dossier-progress')).toBeVisible()
    await expect(doc.locator('.dossier-dag-panel svg')).toBeVisible()
    expect(await doc.locator('.dossier-sub-row').count()).toBeGreaterThan(0)
    // The navigator rail lists the root's scopes with status dots.
    await expect(page.locator(`.dossier-nav [data-nav-id="${smokeId}"]`)).toBeVisible()
    await page.screenshot({ path: `${SHOTS}/dossier-workload-root.png` })

    // ── 2. descend via the embedded DAG into the smoke scope ────────────
    await edgesLoaded(page)
    await dagNode(page, smokeId).click()
    expect(new URL(page.url()).pathname).toBe(`/f/${smokeId}`)
    await expect(doc.locator('.dossier-title')).toContainText('TE8-DOSSIER-SMOKE')

    // ── 3. the body renders — markdown + the mermaid block as inline SVG ─
    await expect(doc.locator('.markdown-body').first()).toBeVisible()
    await expect(
      doc.locator('.markdown-body .mermaid-diagram svg').first(),
    ).toBeVisible({ timeout: 20000 })

    // TE-6 inside the dossier: sub-issues topo-ordered (C1 before C2 even
    // though C2 was created FIRST — the dependency outranks the date),
    // live markers, and the depends_on edge drawn in the embedded DAG.
    const rowIds = await doc
      .locator('.dossier-sub-row')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-sub-id')))
    expect(rowIds).toEqual([c1, c2])
    await expect(subRow(page, c1).locator('.dossier-dep-marker.ready')).toBeVisible()
    await expect(subRow(page, c2).locator('.dossier-dep-marker.blocked')).toBeVisible()
    await expect(
      page.locator(
        `.dossier-dag [data-edge-kind="depends_on"][data-edge-from="${c2}"][data-edge-to="${c1}"]`,
      ),
    ).toHaveCount(1)
    await page.screenshot({ path: `${SHOTS}/dossier-smoke-scope.png` })

    // ── 4. urgent toggle in the header chip row (TE-5) ───────────────────
    const urgentBefore = await page.evaluate(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      () => (window as any).__trakInbox.urgentCount() as number,
    )
    await doc.locator('.dossier-urgent-toggle').click()
    await expect(doc.locator('.dossier-urgent-toggle')).toHaveClass(/\bon\b/)
    // The inbox badge's urgent suffix updates live.
    await expect(page.locator('.app-nav-urgent-badge')).toHaveText(
      `· ${urgentBefore + 1} urgent`,
    )
    // RPC-verify the write landed.
    await expect
      .poll(async () => {
        for await (const ev of t.facet.get(smokeId!)) {
          if (ev.type === 'facet_detail') return ev.facet.meta?.priority ?? null
        }
        return null
      })
      .toBe('urgent')
    console.log('[smoke] priority=urgent verified over RPC')
    await page.screenshot({ path: `${SHOTS}/dossier-urgent-on.png` })

    // Clear it again — badge drops back.
    await doc.locator('.dossier-urgent-toggle').click()
    await expect(doc.locator('.dossier-urgent-toggle')).not.toHaveClass(/\bon\b/)
    await expect
      .poll(async () => {
        for await (const ev of t.facet.get(smokeId!)) {
          if (ev.type === 'facet_detail') return ev.facet.meta?.priority || 'cleared'
        }
        return null
      })
      .toBe('cleared')
    await expect
      .poll(async () =>
        page.evaluate(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          () => (window as any).__trakInbox.urgentCount() as number,
        ),
      )
      .toBe(urgentBefore)

    // ── 5. a Dependencies ref-click navigates ────────────────────────────
    await dagNode(page, c2).click()
    expect(new URL(page.url()).pathname).toBe(`/f/${c2}`)
    await expect(doc.locator('.dossier-title')).toContainText('TE8-DOSSIER-C2')
    const depRef = doc.locator(`.dossier-dep-block [data-ref-id="${c1}"]`)
    await expect(depRef).toBeVisible()
    await depRef.click()
    expect(new URL(page.url()).pathname).toBe(`/f/${c1}`)
    await expect(doc.locator('.dossier-title')).toContainText('TE8-DOSSIER-C1')
    // Its own dependencies read the other direction: needed by C2.
    await expect(doc.locator(`.dossier-dep-block [data-ref-id="${c2}"]`)).toBeVisible()
    await page.screenshot({ path: `${SHOTS}/dossier-dep-refs.png` })

    // ── 6. reload the deep link → the same dossier ───────────────────────
    await page.reload()
    await page.waitForSelector('.dossier-title', { timeout: 30000 })
    expect(new URL(page.url()).pathname).toBe(`/f/${c1}`)
    await expect(page.locator('.dossier-title')).toContainText('TE8-DOSSIER-C1', {
      timeout: 15000,
    })

    // Browser back walks the document trail (descents were pushes).
    await page.goBack()
    await expect(page.locator('.dossier-title')).toContainText('TE8-DOSSIER-C2')
  } finally {
    // Delete the throwaway subtree regardless of outcome, then prove zero
    // remnants: none of the ids resolve anymore.
    for (const id of [c2, c1, smokeId]) {
      if (!id) continue
      for await (const ev of t.facet.delete(id)) {
        if (ev.type === 'facet_deleted') console.log('[smoke] deleted', ev.id)
      }
      let gone = true
      for await (const ev of t.facet.get(id)) {
        if (ev.type === 'facet_detail') gone = false
      }
      console.log('[smoke] zero remnants for', id, ':', gone)
      if (!gone) throw new Error(`smoke facet ${id} still resolves after delete`)
    }
    t.done()
  }
})
