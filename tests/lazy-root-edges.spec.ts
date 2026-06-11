// Playwright regression for TE-17 — lazy-root edges missing: PLEXUS-FLOW
// (17 stage children, 19 depends_on edges among them) rendered as a flat
// horizontal rank with ZERO edges because the client lost the links for
// the lazily-loaded spec tree.
//
// The defect's mechanics (see core/edge-coverage.ts): the boot-time
// whole-union edge fetch did a last-writer-wins replace; a lazy root
// loaded DURING that window (exactly what a cold deep-link does) had its
// freshly appended edges clobbered, and nothing ever refetched them. The
// cold-deep-link journey below exercises that window deterministically:
// /f/<PLEXUS-FLOW> from a fresh session boots Workload (hundreds of
// links calls) WHILE the spec tree lazy-loads.
//
// Read-only: no smoke facets — the assertions run against the live
// PLEXUS-FLOW spec facet (the defect's own reproduction data).
//
// Assumes vite on :3300 (playwright.config.ts) and trak live on :44107.

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots'
mkdirSync(SHOTS, { recursive: true })

// PLEXUS-FLOW: how it flows — the pipeline as an execution DAG (spec tree).
const FLOW_ID = '06f133d7-3aa8-4432-8b0c-aa6f76d7e518'
// Stage facets named in the TE-17 acceptance (from the facet body).
const STAGE_01 = '9ab7aa7a-db74-48c8-a58e-b8b543c21918' // src · Rust attributes (dep root)
const STAGE_10 = 'b5f6b027-9ac0-40a3-a2bb-91fa652c42e2' // runtime · dispatch (the sink)
const STAGE_12 = '21d861f5-9843-465c-b496-7ff54e63f4a4' // ir · IR JSON (fans out)
const STAGE_13 = 'b596f40d-3884-41a0-b4c1-6cd433d2a274' // client · hub-codegen TS
const STAGE_14 = '3b1bb29d-f1a1-4e21-8bad-b40d0fa5529c' // client · hub-codegen Rust
const STAGE_15 = '1152a05f-0b92-4050-8406-f74dcd0dfcc3' // client · synapse-cc pipeline
const STAGE_16 = 'e540ead9-011b-4032-8025-dcdb9d692f43' // client · credential resolution (dep root)

const EXPECTED_EDGES = 19
const EXPECTED_STAGES = 17

async function login(page: Page): Promise<void> {
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 2000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
}

/** The facet may have been re-authored — skip honestly instead of failing
 *  on someone else's data change. */
async function flowPresent(page: Page): Promise<boolean> {
  return page
    .locator('.dossier-title')
    .textContent({ timeout: 30000 })
    .then((t) => (t ?? '').includes('PLEXUS-FLOW'))
    .catch(() => false)
}

const depEdges = (page: Page) =>
  page.locator('.dossier-dag .dossier-edge[data-edge-kind="depends_on"]')

const nodeY = async (page: Page, id: string): Promise<number> => {
  const y = await page
    .locator(`.dossier-dag [data-dag-node="${id}"] rect.dossier-node-rect`)
    .getAttribute('y')
  expect(y, `node ${id} placed`).not.toBeNull()
  return Number(y)
}

/** Assert the dossier's Execution DAG carries the full 19-edge design:
 *  a true layered DAG, not the defect's flat rank. */
async function assertFlowDag(page: Page): Promise<void> {
  // All 17 stages placed…
  await expect(page.locator('.dossier-dag [data-dag-node]')).toHaveCount(EXPECTED_STAGES, {
    timeout: 30000,
  })
  // …and EXACTLY the 19 internal depends_on edges drawn (the defect: 0).
  await expect(depEdges(page)).toHaveCount(EXPECTED_EDGES, { timeout: 30000 })

  // The 12 → {13, 14, 15} fan-out is drawn (depends_on points
  // dependent → prerequisite, so the edges run FROM 13/14/15 TO 12).
  for (const consumer of [STAGE_13, STAGE_14, STAGE_15]) {
    await expect(
      page.locator(
        `.dossier-dag [data-edge-kind="depends_on"][data-edge-from="${consumer}"][data-edge-to="${STAGE_12}"]`,
      ),
    ).toHaveCount(1)
  }

  // Layered ranks (TE-9: prerequisites above dependents): the two
  // dependency roots (01 + 16) sit on the TOP ranks, dispatch (10) — the
  // unique deepest sink — at the very bottom.
  const ys = new Map<string, number>()
  const ids = await page
    .locator('.dossier-dag [data-dag-node]')
    .evaluateAll((els) =>
      els.map((el) => ({
        id: el.getAttribute('data-dag-node')!,
        y: Number(el.querySelector('rect.dossier-node-rect')?.getAttribute('y') ?? 'NaN'),
      })),
    )
  for (const { id, y } of ids) ys.set(id, y)
  const y01 = ys.get(STAGE_01)!
  const y16 = ys.get(STAGE_16)!
  const y10 = ys.get(STAGE_10)!
  const minY = Math.min(...ys.values())
  const maxY = Math.max(...ys.values())
  expect(y01, 'stage 01 on the top rank').toBe(minY)
  expect(y16, 'stage 16 on a top rank (≤ every non-root stage)').toBeLessThan(y10)
  expect(y10, 'dispatch (10) on the bottom rank').toBe(maxY)
  // A flat row would put everything on ONE rank — demand real depth.
  expect(maxY - minY, 'multiple ranks (not the defect flat row)').toBeGreaterThan(200)
}

test('TE-17 cold deep-link: /f/PLEXUS-FLOW from a fresh session renders the 19-edge layered DAG (boot fetch racing the lazy root)', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
  // Cold: straight to the dossier of a facet in a NEVER-loaded lazy tree.
  // The Workload boot fetch and the lazy spec-tree load now race — the
  // scoped-merge edge writes must let both land.
  await page.goto(`/f/${FLOW_ID}`)
  await login(page)
  await page.waitForSelector('.dossier-title', { timeout: 30000 })
  test.skip(!(await flowPresent(page)), 'PLEXUS-FLOW facet not on this server — nothing to assert')

  await assertFlowDag(page)
  await page.locator('#dossier-sec-dag').scrollIntoViewIfNeeded()
  await page.screenshot({ path: `${SHOTS}/te17-flow-cold-deeplink.png`, fullPage: false })
  // The DAG itself, unclipped (lift the panel's scroll viewport so the
  // artifact shows the WHOLE layered pipeline, top roots to dispatch).
  await page.evaluate(() => {
    const panel = document.querySelector('.dossier-dag-panel') as HTMLElement | null
    if (panel) panel.style.maxHeight = 'none'
  })
  await page
    .locator('.dossier-dag')
    .screenshot({ path: `${SHOTS}/te17-flow-dag-panel.png` })

  // The dossier reports the cohort fetch finished (no stuck loading state).
  await expect(page.locator('.dossier-edges-loading')).toHaveCount(0, { timeout: 30000 })
})

test('TE-17 warm navigation: boot on /, lazy-load the spec tree via the navigator, open PLEXUS-FLOW → 19 edges', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
  await page.goto('/')
  await login(page)
  await page.waitForSelector('.dossier-title', { timeout: 30000 })

  // Navigate to the dossier by id — the store resolves + lazy-loads the
  // containing spec tree exactly like a navigator/search visit.
  await page.evaluate((id) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(window as any).__trakStore.openDossier(id)
  }, FLOW_ID)
  await page.waitForSelector('.dossier-title', { timeout: 30000 })
  test.skip(!(await flowPresent(page)), 'PLEXUS-FLOW facet not on this server — nothing to assert')

  await assertFlowDag(page)

  // The canvas gets the same guarantee: jump to the canvas focused here
  // (the root picker follows to the spec tree), expand PLEXUS-FLOW so its
  // stages join the graph — the visible-set ensure must land their edges.
  await page.locator('.dossier-open-canvas').click()
  await expect(page.locator('.dag-scope')).toBeVisible()
  await page.evaluate((id) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(window as any).__trakStore.expand(id)
  }, FLOW_ID)
  await expect
    .poll(
      async () =>
        page.evaluate(
          () =>
            document.querySelectorAll(
              '.dag-edges g.dag-edge.blocking, .dag-edges g.dag-edge.satisfied',
            ).length,
        ),
      { timeout: 30000 },
    )
    .toBeGreaterThanOrEqual(EXPECTED_EDGES)
  await page.screenshot({ path: `${SHOTS}/te17-flow-canvas.png` })
})
