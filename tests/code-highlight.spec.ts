// TE-13 — syntax highlighting for fenced code blocks (read-only journey).
//
// Against the live FEAT-DOC-01 deep-dive (/f/9d28340f…, wall-to-wall code
// blocks): rust / haskell / json fences carry hljs token spans after the
// lazy highlight.js pass, and the page's mermaid fence still renders to
// inline SVG (the mermaid pipeline is untouched by TE-13).
//
// The negative space — untagged and unknown-language fences must stay
// plain, with zero token spans — is asserted on the dev md-fixture page
// (`/?md-fixture`), because every fence on the live doc page is tagged.
// No facets are created or mutated anywhere in this spec.
//
// Assumes vite on :3300 (playwright.config.ts) and trak live on :44107.

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots'
mkdirSync(SHOTS, { recursive: true })

const FEAT_DOC_01 = '9d28340f-ecef-403b-b952-9cf312599f96'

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

test('FEAT-DOC-01: rust/haskell/json fences highlighted, mermaid untouched', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))

  await boot(page, `/f/${FEAT_DOC_01}`)
  const body = page.locator('.markdown-body').first()
  await expect(body).toBeVisible({ timeout: 15000 })

  // The highlight pass is async (lazy chunk on first fence) — wait for the
  // first rust block to be processed, then assert token spans per language.
  const rust = body.locator('code[data-hl="rust"]').first()
  await expect(rust).toHaveAttribute('data-highlighted', 'true', { timeout: 20000 })
  expect(await rust.locator('span.hljs-keyword').count()).toBeGreaterThan(0)

  const haskell = body.locator('code[data-hl="haskell"]').first()
  await expect(haskell).toHaveAttribute('data-highlighted', 'true', { timeout: 10000 })
  expect(await haskell.locator('span[class*="hljs-"]').count()).toBeGreaterThan(0)

  const json = body.locator('code[data-hl="json"]').first()
  await expect(json).toHaveAttribute('data-highlighted', 'true', { timeout: 10000 })
  expect(await json.locator('span[class*="hljs-"]').count()).toBeGreaterThan(0)

  // Mermaid pipeline untouched: the page's mermaid fence still becomes SVG,
  // and was never tagged for highlighting.
  await expect(body.locator('.mermaid-diagram svg').first()).toBeVisible({ timeout: 30000 })
  expect(await body.locator('code[data-hl="mermaid"]').count()).toBe(0)

  // Evidence shot of the highlighted doc page.
  await page.screenshot({ path: `${SHOTS}/te13-feat-doc-01.png`, fullPage: true })
})

test('md-fixture: untagged and unknown fences stay plain; known langs highlight', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))

  await page.goto('/?md-fixture')
  const body = page.locator('.markdown-body')
  await expect(body).toBeVisible({ timeout: 10000 })

  // Known languages all get token spans.
  for (const lang of ['haskell', 'rust', 'typescript', 'json', 'bash']) {
    const block = body.locator(`code[data-hl="${lang}"]`).first()
    await expect(block).toHaveAttribute('data-highlighted', 'true', { timeout: 20000 })
    expect(await block.locator('span[class*="hljs-"]').count()).toBeGreaterThan(0)
  }

  // Untagged fence: no data-hl, no token spans, content intact and escaped.
  const plain = body.locator('pre > code:not([data-hl]):not([class])')
  await expect(plain.first()).toContainText('plain text fence')
  expect(await plain.first().locator('span').count()).toBe(0)

  // Unknown language fence: default class, no highlighting.
  const unknown = body.locator('code.language-brainfuck')
  expect(await unknown.count()).toBe(1)
  expect(await unknown.locator('span').count()).toBe(0)
  expect(await body.locator('code[data-hl="brainfuck"]').count()).toBe(0)
})
