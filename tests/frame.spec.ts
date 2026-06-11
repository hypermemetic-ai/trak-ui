// TE-18 (facet 400d5221-b91b-473e-afb3-e6ff17d53b59): app frame containment.
//
// The shell is FIXED: sidebar/navigator and top bar never move; the content
// pane is the ONLY scroll container (vertical); wide content (code blocks,
// tables, DAG sections) scrolls inside its own element, never the page.
//
// Three flows, all read-only against live trak:
//   1. every route (dossier, /dag, /inbox, palette-open): window/body
//      scroll offsets stay 0,0 while the content pane scrolls; the
//      topbar + sidebar bounding boxes are immobile — even against
//      programmatic window.scrollTo and scrollIntoView (the TOC anchors'
//      mechanism, which is exactly what used to drag the shell sideways);
//   2. the widest FEAT-DOC dossier produces NO page-level horizontal
//      scrollbar; its wide pre elements scroll internally;
//   3. a narrow window (1024×640 — the pre-fix repro) keeps the dossier
//      route contained: the pane shrinks instead of pushing the shell
//      into horizontal overflow, and section anchors scroll the pane only.
//
// Assumes vite on :3300 and trak live on :44107 (playwright.config.ts).

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots'
mkdirSync(SHOTS, { recursive: true })

// FEAT-DOC-01 — the widest FEAT-DOC body (multiple pre blocks wider than
// the 920px document column at any viewport).
const WIDE_DOC = '9d28340f-ecef-403b-b952-9cf312599f96'

async function boot(page: Page, path = '/'): Promise<void> {
  await page.goto(path)
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 2000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
  await page.waitForSelector('.app-header', { timeout: 30000 })
}

/** Window + root-element scroll offsets — the page-level contract. */
const winScroll = (page: Page): Promise<number[]> =>
  page.evaluate(() => [
    window.scrollX,
    window.scrollY,
    document.documentElement.scrollLeft,
    document.documentElement.scrollTop,
    document.body.scrollLeft,
    document.body.scrollTop,
  ])

const expectWindowPinned = async (page: Page): Promise<void> => {
  expect(await winScroll(page)).toEqual([0, 0, 0, 0, 0, 0])
}

/** Try EVERYTHING that used to move the frame: wheel over the content,
 *  programmatic window scroll, and root-element scrollLeft/Top writes. */
const assault = async (page: Page): Promise<void> => {
  await page.mouse.move(800, 500)
  await page.mouse.wheel(400, 800)
  await page.waitForTimeout(150)
  await page.evaluate(() => {
    window.scrollTo(500, 500)
    document.documentElement.scrollLeft = 200
    document.documentElement.scrollTop = 200
    document.body.scrollLeft = 200
    document.body.scrollTop = 200
  })
  await page.waitForTimeout(150)
}

test('TE-18 flow 1: window stays 0,0 and the shell is immobile on every route — dossier, /dag, /inbox, palette open', async ({
  page,
}) => {
  await boot(page, '/')
  await page.waitForSelector('.dossier-doc', { timeout: 30000 })

  const routes: { path: string; pane: string; sidebar: string | null; ready: string }[] = [
    { path: `/f/${WIDE_DOC}`, pane: '.dossier-main', sidebar: '.dossier-nav', ready: '.dossier-doc' },
    { path: '/', pane: '.dossier-main', sidebar: '.dossier-nav', ready: '.dossier-doc' },
    // /dag has no persistent sidebar (the panel only opens on selection).
    { path: '/dag', pane: '.dag-scroll', sidebar: null, ready: '.dag-node' },
    { path: '/inbox', pane: '.inbox-view', sidebar: null, ready: '.inbox-group' },
  ]

  for (const r of routes) {
    await page.goto(r.path)
    await page.waitForSelector(r.ready, { timeout: 30000 })
    await page.waitForTimeout(500)

    const headerBefore = await page.locator('.app-header').boundingBox()
    const sidebarBefore = r.sidebar ? await page.locator(r.sidebar).boundingBox() : null
    expect(headerBefore, `${r.path}: header box`).not.toBeNull()
    if (r.sidebar) expect(sidebarBefore, `${r.path}: sidebar box`).not.toBeNull()

    // Scroll the pane the designed way (wheel over it) + assault the window.
    const paneBox = await page.locator(r.pane).boundingBox()
    expect(paneBox, `${r.path}: pane box`).not.toBeNull()
    await page.mouse.move(paneBox!.x + paneBox!.width / 2, paneBox!.y + paneBox!.height / 2)
    await page.mouse.wheel(0, 600)
    await page.waitForTimeout(200)
    await assault(page)

    await expectWindowPinned(page)
    expect(await page.locator('.app-header').boundingBox(), `${r.path}: header moved`).toEqual(
      headerBefore,
    )
    if (r.sidebar) {
      expect(
        await page.locator(r.sidebar).boundingBox(),
        `${r.path}: sidebar moved`,
      ).toEqual(sidebarBefore)
    }
  }

  // Palette open (Cmd-K) is part of the audit: the overlay scrolls its own
  // result list; the window stays pinned underneath.
  await page.goto('/')
  await page.waitForSelector('.dossier-doc', { timeout: 30000 })
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
  await page.waitForSelector('.search-palette', { timeout: 10000 })
  const headerBefore = await page.locator('.app-header').boundingBox()
  await assault(page)
  await expectWindowPinned(page)
  expect(await page.locator('.app-header').boundingBox()).toEqual(headerBefore)
  await page.keyboard.press('Escape')
})

test('TE-18 flow 2: the widest FEAT-DOC dossier — no page-level horizontal scrollbar; pre blocks scroll internally; anchors scroll the pane only', async ({
  page,
}) => {
  await boot(page, `/f/${WIDE_DOC}`)
  await page.waitForSelector('.dossier-doc .markdown-body pre', { timeout: 30000 })
  await page.waitForTimeout(800)

  // No page-level horizontal overflow anywhere up the chain.
  const widths = await page.evaluate(() => {
    const de = document.documentElement
    const main = document.querySelector('.dossier-main')!
    return {
      pageSW: de.scrollWidth,
      pageCW: de.clientWidth,
      paneSW: main.scrollWidth,
      paneCW: main.clientWidth,
    }
  })
  expect(widths.pageSW).toBeLessThanOrEqual(widths.pageCW)
  expect(widths.paneSW).toBeLessThanOrEqual(widths.paneCW)

  // The wide content really is wide — it scrolls INSIDE its pre elements.
  const pre = await page.evaluate(() => {
    const pres = [...document.querySelectorAll('.dossier-doc .markdown-body pre')]
    const over = pres.filter((p) => p.scrollWidth > p.clientWidth + 2)
    const probe = over[0] as HTMLElement | undefined
    let scrolled = 0
    if (probe) {
      probe.scrollLeft = 120
      scrolled = probe.scrollLeft
      probe.scrollLeft = 0
    }
    return { overflowing: over.length, scrolled }
  })
  expect(pre.overflowing).toBeGreaterThan(0)
  expect(pre.scrolled).toBeGreaterThan(0)
  await expectWindowPinned(page)

  // Sticky-tab anchors keep working INSIDE the pane: the pane scrolls,
  // the window does not, the shell does not move.
  const headerBefore = await page.locator('.app-header').boundingBox()
  const navBefore = await page.locator('.dossier-nav').boundingBox()
  await page.locator('.dossier-toc button', { hasText: 'Notes' }).click()
  await page.waitForTimeout(900) // smooth scroll settles
  expect(
    await page.evaluate(() => document.querySelector('.dossier-main')!.scrollTop),
  ).toBeGreaterThan(0)
  await expectWindowPinned(page)
  expect(await page.locator('.app-header').boundingBox()).toEqual(headerBefore)
  expect(await page.locator('.dossier-nav').boundingBox()).toEqual(navBefore)

  // Mid-scroll shell screenshot: the long dossier scrolled, shell pinned.
  await page.screenshot({ path: `${SHOTS}/te18-frame-mid-scroll.png` })
})

test.describe('TE-18 flow 3: narrow window (the pre-fix repro)', () => {
  test.use({ viewport: { width: 1024, height: 640 } })

  test('1024×640 dossier stays contained — pane shrinks, scrollIntoView cannot drag the shell', async ({
    page,
  }) => {
    await boot(page, `/f/${WIDE_DOC}`)
    await page.waitForSelector('.dossier-doc', { timeout: 30000 })
    await page.waitForTimeout(800)

    // Pre-fix: documentElement.scrollWidth hit 1192 here (272px nav +
    // un-shrinkable 920px doc) and scrollIntoView dragged the header to
    // x=-124. Both are pinned now.
    const widths = await page.evaluate(() => {
      const de = document.documentElement
      const main = document.querySelector('.dossier-main')!
      return {
        pageSW: de.scrollWidth,
        pageCW: de.clientWidth,
        paneSW: main.scrollWidth,
        paneCW: main.clientWidth,
      }
    })
    expect(widths.pageSW).toBeLessThanOrEqual(widths.pageCW)
    expect(widths.paneSW).toBeLessThanOrEqual(widths.paneCW)

    await page.evaluate(() => {
      window.scrollTo(800, 800)
      document.getElementById('dossier-sec-notes')?.scrollIntoView()
    })
    await page.waitForTimeout(400)
    await expectWindowPinned(page)
    const header = await page.locator('.app-header').boundingBox()
    expect(header!.x).toBe(0)
    expect(header!.y).toBe(0)
    // …and the anchor still worked, inside the pane.
    expect(
      await page.evaluate(() => document.querySelector('.dossier-main')!.scrollTop),
    ).toBeGreaterThan(0)
  })
})
