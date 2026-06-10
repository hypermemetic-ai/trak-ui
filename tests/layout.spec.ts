// Playwright suite for the mermaid-style layered layout (TE-1 follow-up).
//
// Five flows against live trak (READ-ONLY — no writes here), for the flat
// dissolve layout (one global mermaid-style dagre graph):
//   1. Workload top level — feature epics laid out by the engine
//   2. PARITY + USERS-TENANTS dissolved; dep edges ranked TB; no edge
//      crosses a card
//   3. cross-parent blocking edges (CRED-SINK/AUTH-POSTURE-IR → UT-4) are
//      engine-ranked dagre edges, red-dashed, arrowheads on
//   4. recursive dissolve (TRAK-EXEC → SYMBIOTE) — grandchildren join the
//      graph below their parents, no overlaps
//   5. zero-dep children (SYMBIOTE's) chain into a narrow grid, not one
//      endless rank row
//
// Assumes vite on :3300 and trak live on :44107 (playwright.config.ts).

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots'
mkdirSync(SHOTS, { recursive: true })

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
  // Let the first measure pass settle the layout (estimates → real sizes).
  await page.waitForTimeout(400)
}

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

async function expand(page: Page, id: string): Promise<void> {
  await card(page, id).locator('.dag-kids').click()
  await expect(card(page, id).locator('.dag-kids')).toHaveClass(/open/)
  await page.waitForTimeout(450) // FLIP settle
}

async function unhover(page: Page): Promise<void> {
  await page.mouse.move(4, 700)
  await page.waitForTimeout(200)
}

/**
 * The hard requirement: no rendered edge passes THROUGH a node card.
 * Samples every .dag-edge-line path at 4px intervals and asserts no sample
 * falls strictly inside any card rect (shrunk 3px for boundary-anchor
 * tolerance), excluding each edge's own endpoint cards.
 */
async function assertNoEdgeThroughCards(page: Page): Promise<void> {
  const violations = await page.evaluate(() => {
    const out: string[] = []
    const cards = [...document.querySelectorAll<HTMLElement>('.dag-node[data-node-id]')].map(
      (el) => ({ id: el.dataset.nodeId!, r: el.getBoundingClientRect() }),
    )
    for (const line of document.querySelectorAll<SVGPathElement>('.dag-edge-line')) {
      const g = line.closest('[data-edge-key]') as SVGGElement | null
      const key = (g?.getAttribute('data-edge-key') ?? '').replace(/^contain:/, '')
      const [up, down] = key.split('->')
      const len = line.getTotalLength()
      if (!Number.isFinite(len) || len === 0) continue
      const svg = line.ownerSVGElement!
      const svgR = svg.getBoundingClientRect()
      for (let d = 0; d <= len; d += 4) {
        const p = line.getPointAtLength(d)
        const px = svgR.left + p.x
        const py = svgR.top + p.y
        for (const c of cards) {
          if (c.id === up || c.id === down) continue
          const m = 3
          if (
            px > c.r.left + m &&
            px < c.r.right - m &&
            py > c.r.top + m &&
            py < c.r.bottom - m
          ) {
            out.push(`${key} passes through card ${c.id} at (${Math.round(px)},${Math.round(py)})`)
            d = len + 1
            break
          }
        }
      }
    }
    return out
  })
  expect(violations).toEqual([])
}

// ─── flow 1: top level ──────────────────────────────────────────────────────

test('flow 1: Workload top level — epics laid out by the engine', async ({ page }) => {
  await boot(page)
  // The five feature epics render as engine-positioned cards.
  for (const t of ['PARITY', 'ZERO-TO-100', 'USERS-TENANTS', 'TRAK-EXEC', 'ARB-CHILD']) {
    await expect(page.locator('.dag-node', { hasText: t })).toBeVisible()
  }
  const positioned = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.dag-root-row > .dag-node')].every(
      (el) => getComputedStyle(el).position === 'absolute',
    ),
  )
  expect(positioned).toBe(true)
  // No two top-level cards overlap.
  const overlaps = await page.evaluate(() => {
    const rs = [...document.querySelectorAll('.dag-root-row > .dag-node')].map((el) =>
      el.getBoundingClientRect(),
    )
    let n = 0
    for (let i = 0; i < rs.length; i++)
      for (let j = i + 1; j < rs.length; j++) {
        const a = rs[i]!
        const b = rs[j]!
        if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) n++
      }
    return n
  })
  expect(overlaps).toBe(0)
  // Nodes stay on screen — no horizontal scroll at the top level.
  const scroll = await page.evaluate(() => {
    const el = document.querySelector('.dag-scroll')!
    return { sw: el.scrollWidth, cw: el.clientWidth }
  })
  expect(scroll.sw).toBeLessThanOrEqual(scroll.cw)
  await unhover(page)
  await page.screenshot({ path: `${SHOTS}/layout-flow1-top-level.png` })
})

// ─── flow 2: ranked TB + intersection assertion ─────────────────────────────

test('flow 2: PARITY expanded; USERS-TENANTS dep edges ranked TB; no edge crosses a card', async ({
  page,
}) => {
  await boot(page)
  const parity = await idByTitle(page, 'PARITY')
  await expand(page, parity)
  await unhover(page)
  await page.screenshot({ path: `${SHOTS}/layout-flow2-parity-expanded.png` })

  // USERS-TENANTS carries real sibling dep edges — assert TB ranking there.
  const ut = await idByTitle(page, 'USERS-TENANTS')
  await expand(page, ut)
  // Edges stream in the background; wait for at least one intra-box edge.
  await expect
    .poll(
      async () =>
        page.evaluate(() => document.querySelectorAll('[data-edge-key]').length),
      { timeout: 30000 },
    )
    .toBeGreaterThan(0)
  await unhover(page)

  // Every rendered edge between two direct children of USERS-TENANTS must
  // flow top→bottom: upstream card bottom above downstream card top.
  const badRanks = await page.evaluate((utId) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const store = (window as any).__trakStore
    const idx = store.index()
    const parentOf = (id: string) => idx.byId.get(id)?.parentId
    const out: string[] = []
    for (const g of document.querySelectorAll<SVGGElement>('[data-edge-key]')) {
      const key = g.getAttribute('data-edge-key')!
      if (key.startsWith('contain:')) continue // dep edges only
      const [up, down] = key.split('->')
      if (parentOf(up!) !== utId || parentOf(down!) !== utId) continue
      const upEl = document.querySelector(`.dag-node[data-node-id="${up}"]`)
      const downEl = document.querySelector(`.dag-node[data-node-id="${down}"]`)
      if (!upEl || !downEl) continue
      const a = upEl.getBoundingClientRect()
      const b = downEl.getBoundingClientRect()
      if (a.bottom > b.top) out.push(`${key}: upstream bottom ${a.bottom} !< downstream top ${b.top}`)
    }
    return out
  }, ut)
  expect(badRanks).toEqual([])

  await assertNoEdgeThroughCards(page)
  await page.screenshot({ path: `${SHOTS}/layout-flow2-users-tenants-ranked.png` })
})

// ─── flow 3: cross-box edges route around boxes ─────────────────────────────

test('flow 3: cross-parent blocking edges (CRED-SINK/AUTH-POSTURE-IR → UT-4) are engine-ranked', async ({
  page,
}) => {
  await boot(page)
  const parity = await idByTitle(page, 'PARITY')
  const ut = await idByTitle(page, 'USERS-TENANTS')
  await expand(page, parity)
  await expand(page, ut)

  const credSink = await idByTitle(page, 'CRED-SINK —')
  const authPosture = await idByTitle(page, 'AUTH-POSTURE-IR')
  const ut4 = await idByTitle(page, 'UT-4')

  for (const upstream of [credSink, authPosture]) {
    const edge = page.locator(`[data-edge-key="${upstream}->${ut4}"]`)
    await expect(edge).toHaveCount(1, { timeout: 30000 })
    await expect(edge).toHaveClass(/blocking/) // upstream pending → red dashed
    // Arrowhead at the dependent end.
    await expect(edge.locator('.dag-edge-line')).toHaveAttribute(
      'marker-end',
      'url(#dag-arrow-blocking)',
    )
  }
  await unhover(page)
  await assertNoEdgeThroughCards(page)
  await page.screenshot({ path: `${SHOTS}/layout-flow3-cross-box-routes.png`, fullPage: true })
})

// ─── flow 4: deep nesting ───────────────────────────────────────────────────

test('flow 4: TRAK-EXEC → SYMBIOTE — recursive dissolve ranks grandchildren below', async ({ page }) => {
  await boot(page)
  const te = await idByTitle(page, 'TRAK-EXEC')
  await expand(page, te)
  const sym = await idByTitle(page, 'SYMBIOTE')
  await expand(page, sym)

  // SYMBIOTE's children joined the graph, strictly below the SYMBIOTE card.
  const symRect = (await card(page, sym).boundingBox())!
  const symKids = await page.evaluate((symId) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const store = (window as any).__trakStore
    const idx = store.index()
    const out: string[] = []
    for (const n of idx.byId.values()) if (n.parentId === symId) out.push(n.id)
    return out.filter((id) => store.visible().has(id))
  }, sym)
  expect(symKids.length).toBeGreaterThanOrEqual(4)
  for (const kid of symKids) {
    const r = (await card(page, kid).boundingBox())!
    expect(r.y).toBeGreaterThan(symRect.y + symRect.height - 1)
  }

  // No two visible cards overlap anywhere in the graph.
  const overlapping = await page.evaluate(() => {
    const rs = [...document.querySelectorAll('.dag-node[data-node-id]')].map((el) =>
      el.getBoundingClientRect(),
    )
    let n = 0
    for (let i = 0; i < rs.length; i++)
      for (let j = i + 1; j < rs.length; j++) {
        const a = rs[i]!
        const b = rs[j]!
        if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) n++
      }
    return n
  })
  expect(overlapping).toBe(0)
  await unhover(page)
  await page.screenshot({ path: `${SHOTS}/layout-flow4-deep-dissolve.png` })
})

// ─── flow 5: loose children chain into a narrow grid ───────────────────────

test('flow 5: SYMBIOTE (zero dep edges among children) grids via chains', async ({ page }) => {
  await boot(page)
  const te = await idByTitle(page, 'TRAK-EXEC')
  await expand(page, te)
  const sym = await idByTitle(page, 'SYMBIOTE')
  await expand(page, sym)
  // Edges may still be streaming; settle.
  await page.waitForTimeout(800)

  const facts = await page.evaluate((symId) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const w = window as any
    const store = w.__trakStore
    const lay = w.__dagLayout()
    const idx = store.index()
    const kids: string[] = []
    for (const n of idx.byId.values()) if (n.parentId === symId) kids.push(n.id)
    const kidSet = new Set(kids)
    // Dep edges touching any SYMBIOTE child (in the full edge list).
    const touching = store
      .edges()
      .filter(
        (e: { fromId: string; toId: string; kind: string }) =>
          e.kind === 'depends_on' && (kidSet.has(e.fromId) || kidSet.has(e.toId)),
      ).length
    const rows = new Set(kids.map((id) => Math.round(lay.nodes.get(id)?.abs.y ?? -1)))
    const routed = kids.filter((a) =>
      kids.some((b) => lay.routes.has(`${a}->${b}`) || lay.routes.has(`${b}->${a}`)),
    ).length
    return { kidCount: kids.length, touching, rows: rows.size, routed, ms: w.__dagLayoutMs }
  }, sym)

  expect(facts.kidCount).toBeGreaterThanOrEqual(4)
  expect(facts.touching).toBe(0) // precondition: truly loose children
  expect(facts.routed).toBe(0) // no dep routes among them
  expect(facts.rows).toBeGreaterThan(1) // chained into a grid, not one row
  await unhover(page)
  await page.screenshot({ path: `${SHOTS}/layout-flow5-chain-grid.png` })
})

// ─── perf probe: layout time with the AUTHZ subtree open (~110 nodes) ───────

test('perf: layout stays fast with USERS-TENANTS + AUTHZ expanded', async ({ page }) => {
  await boot(page)
  const ut = await idByTitle(page, 'USERS-TENANTS')
  await expand(page, ut)
  const authz = await idByTitle(page, 'AUTHZ')
  await expand(page, authz)
  // Push past the 108-visible-node mark: open two more feature epics.
  await expand(page, await idByTitle(page, 'ZERO-TO-100'))
  await expand(page, await idByTitle(page, 'TRAK-EXEC'))
  // Wait until edges are loaded so the layout includes the dense AUTHZ graph.
  await expect
    .poll(async () => page.evaluate(() => document.querySelectorAll('[data-edge-key]').length), {
      timeout: 30000,
    })
    .toBeGreaterThan(50)
  const stats = await page.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const w = window as any
    const visible = w.__trakStore.visible().size
    return { visible, ms: w.__dagLayoutMs as number }
  })
  console.log(`[perf] visible nodes=${stats.visible} layout=${stats.ms.toFixed(1)}ms`)
  expect(stats.visible).toBeGreaterThan(108)
  expect(stats.ms).toBeLessThan(250)
  await unhover(page)
  await page.screenshot({ path: `${SHOTS}/layout-perf-authz-open.png`, fullPage: true })
})
