// DAG-LAB — cycle all twelve layout modes against live trak (READ-ONLY).
// trak parent plan: 1301605d-32c9-492d-8fa3-548b728b3b1a
//
// For each mode: switch live, assert every visible card got finite
// engine-positioned geometry inside the canvas, no page errors, screenshot.
// Also exercises the switcher <select> and localStorage persistence.

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots'
mkdirSync(SHOTS, { recursive: true })

const MODES = [
  'stable',
  'dissolve',
  'metro',
  'radial',
  'lanes',
  'waves',
  'treemap',
  'icicle',
  'force',
  'diagonal',
  'outline',
  'epics',
]

async function boot(page: Page): Promise<void> {
  // Post-cutover reality (verified live 2026-06-10): trak accepts ONLY the
  // idp's RS256 tokens — legacy identity.login still mints HS256 but every
  // authed call rejects it, so the form's idp-first path is the one that
  // logs in. (The old legacy-pinning abort would now break login entirely.)
  await page.goto('/dag')
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 2000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
  await page.waitForSelector('.dag-node', { timeout: 30000 })
  await page.waitForTimeout(400)
}

async function idByTitle(page: Page, prefix: string): Promise<string> {
  const id = await page.evaluate((p) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const idx = (window as any).__trakStore?.index?.()
    if (!idx) return null
    for (const n of idx.byId.values()) if (n.title.startsWith(p)) return n.id
    return null
  }, prefix)
  if (!id) throw new Error(`not loaded: ${prefix}`)
  return id
}

test('DAG-LAB: all twelve modes lay out the live Workload', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(err.message))

  await boot(page)
  for (const prefix of ['PARITY', 'USERS-TENANTS']) {
    const id = await idByTitle(page, prefix)
    await page.locator(`.dag-node[data-node-id="${id}"] .dag-kids`).click()
    await page.waitForTimeout(400)
  }
  // Let the dep edges stream in so every mode sees the full graph.
  await expect
    .poll(async () => page.evaluate(() => document.querySelectorAll('[data-edge-key]').length), {
      timeout: 30000,
    })
    .toBeGreaterThan(3)

  for (const mode of MODES) {
    await page.evaluate((m) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(window as any).__dagSetLayout(m)
    }, mode)
    await page.waitForTimeout(650) // FLIP settle
    const facts = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const w = window as any
      const lay = w.__dagLayout()
      const visible: string[] = [...w.__trakStore.visible()]
      let bad = 0
      for (const id of visible) {
        const p = lay.nodes.get(id)
        if (
          !p ||
          ![p.rel.x, p.rel.y, p.rel.w, p.rel.h].every(Number.isFinite) ||
          p.rel.w <= 0 ||
          p.rel.h <= 0
        ) {
          bad++
        }
      }
      const root = document.querySelector('.dag-root-row') as HTMLElement
      return {
        mode: w.__dagLayoutMode(),
        visible: visible.length,
        bad,
        rootW: root.offsetWidth,
        rootH: root.offsetHeight,
        ms: w.__dagLayoutMs as number,
      }
    })
    console.log(`[mode] ${JSON.stringify(facts)}`)
    expect(facts.mode).toBe(mode)
    expect(facts.bad).toBe(0)
    expect(facts.rootW).toBeGreaterThan(0)
    expect(facts.rootH).toBeGreaterThan(0)
    await page.mouse.move(4, 780)
    await page.waitForTimeout(150)
    await page.screenshot({ path: `${SHOTS}/mode-${mode}.png` })
  }
  expect(errors).toEqual([])

  // The switcher <select> drives the same path.
  await page.locator('.dag-layout-switch select').selectOption('waves')
  await page.waitForTimeout(500)
  expect(
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (window as any).__dagLayoutMode()
    }),
  ).toBe('waves')

  // Persisted across reload.
  await page.reload()
  await page.waitForSelector('.dag-node', { timeout: 30000 })
  expect(
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (window as any).__dagLayoutMode()
    }),
  ).toBe('waves')
})
