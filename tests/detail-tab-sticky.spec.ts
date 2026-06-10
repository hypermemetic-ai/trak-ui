// Acceptance flows for the two detail-panel refinements:
//  1. children band in the deps diagram (containment group, dedupe rule)
//  2. sticky detail-panel tab across selection changes + ?tab= deep links
//
// Runs against a live trak-ui (default :3000; override with PW_BASE_URL).

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots/detail-tab-sticky'
mkdirSync(SHOTS, { recursive: true })

// CRED-SINK is a PARITY epic with 4 children; CRED-SINK-4 depends on 1,2,3.
const CRED_SINK_EPIC = 'bf00e417-5101-4618-963f-4ea52a784fa0'
const CRED_SINK_4 = '02d74d0e-69b2-4874-b89a-0b6e31a0b0e0'

async function login(page: Page): Promise<void> {
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 1500 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
}

async function waitInboxLoaded(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const el = document.querySelector('.inbox-total')
      const n = parseInt(el?.textContent ?? '0', 10)
      return Number.isFinite(n) && n > 0
    },
    { timeout: 20000 },
  )
}

/** The deps diagram for the current selection, fully resolved (deps + children). */
async function waitDepsRendered(page: Page): Promise<void> {
  await expect(page.locator('.deps-flow .flow-svg')).toBeVisible({ timeout: 25000 })
}

test('flow A: CRED-SINK deps tab shows dep context AND 4 children as a distinct band', async ({
  page,
}) => {
  await page.goto(`/b/${CRED_SINK_EPIC}?sel=${CRED_SINK_EPIC}`)
  await login(page)
  await expect(page.locator('.detail-panel')).toBeVisible({ timeout: 15000 })
  await page.locator('.detail-tab', { hasText: 'deps' }).click()
  await waitDepsRendered(page)

  // The containment band is present and labeled.
  await expect(page.locator('.flow-children-band')).toBeVisible()
  await expect(page.locator('.flow-children-label')).toHaveText('CHILDREN')

  // All 4 children render as chips (none of them are dep nodes of the epic,
  // so nothing is deduped here).
  const chips = page.locator('.flow-child:not(.flow-child-more)')
  await expect(chips).toHaveCount(4)
  const childIds = await chips.evaluateAll((els) =>
    els.map((el) => el.getAttribute('data-child-id')),
  )
  expect(childIds).toContain(CRED_SINK_4)

  // Tab choice landed in the URL via replace.
  expect(new URL(page.url()).searchParams.get('tab')).toBe('deps')
  await page.screenshot({ path: `${SHOTS}/flowA-epic-children-band.png` })
})

test('flow B: clicking child CRED-SINK-4 moves selection, tab stays deps, diagram reloads', async ({
  page,
}) => {
  await page.goto(`/b/${CRED_SINK_EPIC}?sel=${CRED_SINK_EPIC}&tab=deps`)
  await login(page)
  await waitDepsRendered(page)

  await page.locator(`.flow-child[data-child-id="${CRED_SINK_4}"]`).click()
  await page.waitForFunction(
    (id) => (window as any).__trakStore.selected() === id,
    CRED_SINK_4,
    { timeout: 5000 },
  )
  // Tab is sticky across the selection change.
  await expect(page.locator('.detail-tab.active')).toHaveText('deps')
  expect(new URL(page.url()).searchParams.get('tab')).toBe('deps')
  expect(new URL(page.url()).searchParams.get('sel')).toBe(CRED_SINK_4)

  // The new focal's diagram: CRED-SINK-4 + its three upstream deps.
  await waitDepsRendered(page)
  const depNodes = await page.locator('.deps-flow .flow-node').count()
  console.log('[flowB] CRED-SINK-4 flow nodes:', depNodes)
  expect(depNodes).toBeGreaterThanOrEqual(4)
  await page.screenshot({ path: `${SHOTS}/flowB-child-click-sticky-deps.png` })
})

test('flow C: deep link with ?tab=deps opens the panel on the deps tab', async ({
  page,
}) => {
  await page.goto(`/b/${CRED_SINK_EPIC}?sel=${CRED_SINK_4}&tab=deps`)
  await login(page)
  await expect(page.locator('.detail-panel')).toBeVisible({ timeout: 15000 })
  await expect(page.locator('.detail-tab.active')).toHaveText('deps')
  await waitDepsRendered(page)
  await page.screenshot({ path: `${SHOTS}/flowC-deep-link-tab-deps.png` })
})

test('flow D: inbox — enter, deps, j/k to another row, enter → still deps', async ({
  page,
}) => {
  await page.goto('/inbox')
  await login(page)
  await waitInboxLoaded(page)

  await page.keyboard.press('j')
  await page.keyboard.press('Enter')
  await expect(page.locator('.detail-panel')).toBeVisible({ timeout: 10000 })
  await expect(page.locator('.detail-tab.active')).toHaveText('body')

  await page.locator('.detail-tab', { hasText: 'deps' }).click()
  await expect(page.locator('.detail-tab.active')).toHaveText('deps')

  await page.keyboard.press('j')
  await page.keyboard.press('Enter')
  const cursorId = await page
    .locator('.inbox-row.is-cursor')
    .getAttribute('data-facet-id')
  await page.waitForFunction(
    (id) => (window as any).__trakStore.selected() === id,
    cursorId,
    { timeout: 5000 },
  )
  // Still the deps tab, in the inbox destination's panel.
  await expect(page.locator('.detail-tab.active')).toHaveText('deps')
  expect(new URL(page.url()).pathname).toBe('/inbox')
  expect(new URL(page.url()).searchParams.get('tab')).toBe('deps')
  await page.screenshot({ path: `${SHOTS}/flowD-inbox-sticky-deps.png` })
})
