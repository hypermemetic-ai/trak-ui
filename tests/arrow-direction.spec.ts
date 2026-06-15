// TE-20 (facet 961f8533-a983-4b15-96d6-ef8b43ef76df): dependency arrows
// point at the NEXT work — 'needed by', not 'depends on'.
//
// depends_on edges RENDER with the arrowhead on the DEPENDENT (downstream)
// end, traveling WITH the top-down execution flow; stored semantics
// (fromId depends_on toId) are unchanged. Read-only against live trak:
//
//   1. PLEXUS-FLOW dossier: every depends_on route in the Execution DAG
//      runs DOWNWARD and terminates at the DEPENDENT's node box (the
//      data-edge-from endpoint); the legend reads 'needed by' (and keeps
//      'blocks'); edge labels read 'needed by'. Same property after
//      switching the depth toggle to All.
//   2. A stage facet's Context DAG (TE-10 surface) has the same property.
//   3. The canvas (already flow-aligned): the CRED-SINK → UT-4 dependency
//      route's END is at the dependent card, not the prerequisite.
//
// Assumes vite on :3300 and trak live on :44107 (playwright.config.ts).

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots'
mkdirSync(SHOTS, { recursive: true })

const PLEXUS_FLOW = '06f133d7-3aa8-4432-8b0c-aa6f76d7e518'

async function boot(page: Page, path: string): Promise<void> {
  await page.goto(path)
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 2000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
}

/**
 * For every depends_on edge inside `svgSel`, measure the rendered route:
 * the path must run DOWNWARD (end below start) and its END point must sit
 * nearer the DEPENDENT's node box (data-edge-from — the depends_on source)
 * than the prerequisite's (data-edge-to). Elided ('via hidden') edges are
 * synthetic depends_on chains and must obey the same reading.
 */
async function violations(page: Page, svgSel: string, nodeAttr: string): Promise<string[]> {
  return page.evaluate(
    ([svg, attr]) => {
      const out: string[] = []
      const boxOf = (id: string): DOMRect | null => {
        const el = document.querySelector(`${svg} [${attr}="${id}"] rect`)
        return el ? el.getBoundingClientRect() : null
      }
      const center = (r: DOMRect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 })
      const edges = document.querySelectorAll<SVGGElement>(
        `${svg} .dossier-edge[data-edge-kind="depends_on"]`,
      )
      if (edges.length === 0) out.push(`${svg}: no depends_on edges found`)
      for (const g of edges) {
        const dependent = g.getAttribute('data-edge-from')!
        const prereq = g.getAttribute('data-edge-to')!
        const path = g.querySelector<SVGPathElement>('path.line')
        if (!path) continue
        const m = path.getScreenCTM()
        if (!m) continue
        const total = path.getTotalLength()
        const toScreen = (p: DOMPoint) => p.matrixTransform(m)
        const start = toScreen(path.getPointAtLength(0) as unknown as DOMPoint)
        const end = toScreen(path.getPointAtLength(total) as unknown as DOMPoint)
        if (end.y <= start.y) {
          out.push(`${dependent.slice(0, 8)}←${prereq.slice(0, 8)}: route runs UP (${start.y.toFixed(0)} → ${end.y.toFixed(0)})`)
        }
        const db = boxOf(dependent)
        const pb = boxOf(prereq)
        if (db && pb) {
          const d2 = (p: { x: number; y: number }, r: DOMRect): number => {
            const c = center(r)
            return (p.x - c.x) ** 2 + (p.y - c.y) ** 2
          }
          if (d2(end, db) >= d2(end, pb)) {
            out.push(`${dependent.slice(0, 8)}←${prereq.slice(0, 8)}: arrowhead nearer the prerequisite`)
          }
        }
      }
      return out
    },
    [svgSel, nodeAttr] as const,
  )
}

test('TE-20: PLEXUS-FLOW dossier — every dependency arrow points down at the consuming stage; legend reads needed-by (Direct and All)', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
  await boot(page, `/f/${PLEXUS_FLOW}`)
  await page.waitForSelector('.dossier-dag', { timeout: 30000 })
  // Let the cohort's edge fetch land (the layout re-ranks when it does).
  await expect(page.locator('.dossier-dag .dossier-edge[data-edge-kind="depends_on"]').first())
    .toBeVisible({ timeout: 30000 })
  await page.waitForTimeout(600)

  // Every depends_on route: downward, arrowhead at the dependent.
  expect(await violations(page, '.dossier-dag', 'data-dag-node')).toEqual([])

  // Labels on the rendered edges read the new direction.
  const labels = await page
    .locator('.dossier-dag .dossier-edge[data-edge-kind="depends_on"] text')
    .allTextContents()
  expect(labels.length).toBeGreaterThan(0)
  for (const l of labels) expect(['needed by', 'via hidden']).toContain(l)

  // Legend: 'needed by' replaces 'depends_on'; blocks keeps its line.
  const legend = page.locator('.dossier-dag-legend')
  await expect(legend).toContainText('needed by')
  await expect(legend).toContainText('blocks')
  await expect(legend).not.toContainText('depends_on')
  await expect(legend).not.toContainText('depends on')

  // Screenshot: the acceptance artifact — every arrow pointing down toward
  // the consuming stage.
  await page.locator('#dossier-sec-dag').screenshot({
    path: `${SHOTS}/te20-plexus-flow-arrows.png`,
  })

  // The TE-12 All view obeys the same reading (incl. any overlay edges).
  await page.locator('.dossier-depth-toggle [data-depth="all"]').click()
  await expect(page.locator('.dossier-dag .dossier-edge[data-edge-kind="depends_on"]').first())
    .toBeVisible({ timeout: 30000 })
  await page.waitForTimeout(600)
  expect(await violations(page, '.dossier-dag', 'data-dag-node')).toEqual([])
})

test('TE-20: a stage facet\'s Context DAG (TE-10) reads needed-by too', async ({ page }) => {
  await boot(page, `/f/${PLEXUS_FLOW}`)
  await page.waitForSelector('.dossier-dag', { timeout: 30000 })
  // Descend into a mid-pipeline stage via its node in the execution DAG.
  const stage = page.locator('.dossier-dag [data-dag-node]', { hasText: 'stage 06' }).first()
  await stage.click()
  await page.waitForSelector('.dossier-ctx-dag', { timeout: 30000 })
  await expect(
    page.locator('.dossier-ctx-dag .dossier-edge[data-edge-kind="depends_on"]').first(),
  ).toBeVisible({ timeout: 30000 })
  await page.waitForTimeout(600)
  expect(await violations(page, '.dossier-ctx-dag', 'data-ctx-node')).toEqual([])
})

test('TE-20: the canvas dependency route ends at the dependent card (CRED-SINK → UT-4)', async ({
  page,
}) => {
  await boot(page, '/dag')
  await page.waitForSelector('.dag-node', { timeout: 30000 })
  await page.waitForTimeout(400)

  const idByTitle = async (prefix: string): Promise<string> => {
    const id = await page.evaluate((p) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const idx = (window as any).__trakStore?.index?.()
      if (!idx) return null
      for (const n of idx.byId.values()) if (n.title.startsWith(p)) return n.id
      return null
    }, prefix)
    if (!id) throw new Error(`facet titled "${prefix}…" not loaded`)
    return id
  }
  const expand = async (id: string): Promise<void> => {
    await page.locator(`.dag-node[data-node-id="${id}"] .dag-kids`).click()
    await page.waitForTimeout(450)
  }
  await expand(await idByTitle('PARITY'))
  await expand(await idByTitle('USERS-TENANTS'))
  const credSink = await idByTitle('CRED-SINK —')
  const ut4 = await idByTitle('UT-4')

  const edge = page.locator(`[data-edge-key="${credSink}->${ut4}"] .dag-edge-line`)
  await expect(edge).toHaveCount(1, { timeout: 30000 })

  const ok = await page.evaluate(
    ([key, downId, upId]) => {
      const path = document.querySelector<SVGPathElement>(
        `[data-edge-key="${key}"] .dag-edge-line`,
      )
      const down = document.querySelector(`.dag-node[data-node-id="${downId}"]`)
      const up = document.querySelector(`.dag-node[data-node-id="${upId}"]`)
      if (!path || !down || !up) return 'missing elements'
      const m = path.getScreenCTM()!
      const end = (path.getPointAtLength(path.getTotalLength()) as unknown as DOMPoint)
        .matrixTransform(m)
      const c = (r: DOMRect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 })
      const d2 = (p: { x: number; y: number }, r: DOMRect): number => {
        const q = c(r)
        return (p.x - q.x) ** 2 + (p.y - q.y) ** 2
      }
      const db = down.getBoundingClientRect()
      const ub = up.getBoundingClientRect()
      return d2(end, db) < d2(end, ub) ? 'ok' : 'arrowhead nearer the prerequisite'
    },
    [`${credSink}->${ut4}`, ut4, credSink] as const,
  )
  expect(ok).toBe('ok')
})
