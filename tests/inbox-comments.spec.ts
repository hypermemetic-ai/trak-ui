// TE-19 (facet fbf0b7e2-bab9-471e-b190-633fe2604eb6): the inbox accepts
// comments — reply from the row.
//
// One throwaway smoke facet drives the whole acceptance flow:
//   create (RPC) a pending facet under TRAK-EXEC → /inbox → filter to it →
//   expand its group → 💬 comment opens the inline thread (count + empty
//   state) → post via the composer (⌘-Enter) → optimistic append renders →
//   RPC-verify the comment landed in the facet's discuss thread → the
//   preview shows it with the updated count → Esc closes, `c` on the
//   cursor row reopens with focus in the textarea → "full thread in
//   dossier →" lands on the dossier scrolled to the Notes section with the
//   same comment → comment + facet deleted in finally (zero remnants).
//
// Assumes vite on :3300 and trak live on :44107 (playwright.config.ts).

import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const SHOTS = 'tests/screenshots'
mkdirSync(SHOTS, { recursive: true })

const TRAK_EXEC = '47d963e8-a4ab-4efc-a80b-543b2630c21b'
const TITLE = 'TE19-CMT-SMOKE-FACET — safe to delete'
const COMMENT = 'TE19 smoke comment — reply from the row (safe to delete)'

async function boot(page: Page, path = '/inbox'): Promise<void> {
  await page.goto(path)
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 2000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
  await page.waitForSelector('.inbox-view', { timeout: 30000 })
}

/** Node-side RPC client (same transport the app uses, over the Node ws). */
async function rpcClients() {
  const { PlexusRpcClient } = await import('../src/lib/trak/transport')
  const { createFacetClient } = await import('../src/lib/trak/facet/client')
  const { createDiscussClient } = await import('../src/lib/trak/discuss/client')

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
    discuss: createDiscussClient(rpc),
    done: () => rpc.disconnect(),
  }
}

test('TE-19: post a comment from an inbox row → discuss-verified → preview + count → keyboard (c / esc / ⌘-Enter) → dossier Notes', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
  const t = await rpcClients()
  let smokeId: string | null = null

  try {
    // ── RPC: one pending smoke facet (so it appears in the inbox) ────────
    for await (const ev of t.facet.create(TITLE, 'TE-19 inbox-comments smoke body', TRAK_EXEC, 'pending')) {
      if (ev.type === 'facet_created') smokeId = ev.facet.id
      if (ev.type === 'error') throw new Error(`facet.create failed: ${ev.message}`)
    }
    if (!smokeId) throw new Error('facet.create returned no id')

    // ── Inbox: filter to the smoke row, expand its group ─────────────────
    await boot(page)
    // Groups are titled by their epic (one level below Workload), so filter
    // by the smoke title and expand the single group that survives.
    await page.locator('.inbox-filter-text').fill('TE19-CMT-SMOKE')
    const group = page.locator('.inbox-group')
    await expect(group).toHaveCount(1, { timeout: 30000 })
    await group.locator('.inbox-group-toggle').click()
    const row = page.locator(`.inbox-row[data-facet-id="${smokeId}"]`)
    await expect(row).toBeVisible()

    // ── The comment affordance opens the inline thread ───────────────────
    await row.locator('.inbox-comment-toggle').click()
    const comments = row.locator('.inbox-row-comments')
    await expect(comments).toBeVisible()
    await expect(comments.locator('.inbox-comments-count')).toHaveText('0 comments', {
      timeout: 15000,
    })
    // The affordance focused the composer (it shares openComposer with `c`).
    const textarea = comments.locator('.inbox-comment-compose textarea')
    await expect(textarea).toBeFocused()

    // ── Compose + ⌘-Enter posts through the dossier's discuss write path ──
    await textarea.fill(COMMENT)
    await textarea.press('ControlOrMeta+Enter')

    // Optimistic append: the comment text renders without waiting for the
    // server round-trip to be acknowledged anywhere else.
    await expect(comments.locator('.dag-note').last()).toContainText(
      'reply from the row',
      { timeout: 10000 },
    )

    // ── RPC-verify it landed in the facet's discuss thread ───────────────
    const listBodies = async (): Promise<string[]> => {
      const out: string[] = []
      for await (const ev of t.discuss.list(smokeId!, null, null)) {
        if (ev.type === 'comment_list') for (const c of ev.comments) out.push(c.body)
      }
      return out
    }
    await expect.poll(listBodies, { timeout: 20000 }).toContain(COMMENT)

    // Preview + count reflect the server thread after the reload.
    await expect(comments.locator('.inbox-comments-count')).toHaveText('1 comment', {
      timeout: 15000,
    })
    await expect(comments.locator('.dag-note')).toHaveCount(1)
    await page.screenshot({ path: `${SHOTS}/te19-inbox-comment-posted.png` })

    // ── Keyboard: Esc (in the textarea) closes; `c` reopens focused ──────
    await textarea.press('Escape')
    await expect(comments).toHaveCount(0)
    await page.keyboard.press('c')
    await expect(row.locator('.inbox-row-comments')).toBeVisible()
    await expect(row.locator('.inbox-comment-compose textarea')).toBeFocused()
    // The thread re-loads on reopen — the posted comment is still there.
    await expect(row.locator('.inbox-row-comments .dag-note')).toHaveCount(1, {
      timeout: 15000,
    })

    // ── One click to the dossier's Notes section, same thread ────────────
    await row.locator('.inbox-comments-dossier').click()
    await expect(page.locator('.dossier-title')).toContainText('TE19-CMT-SMOKE', {
      timeout: 30000,
    })
    expect(new URL(page.url()).pathname).toBe(`/f/${smokeId}`)
    await expect(page.locator('.dag-notes .dag-note').last()).toContainText(
      'reply from the row',
      { timeout: 15000 },
    )
    // The jump scrolled the PANE to the Notes section; the window never moves.
    await expect
      .poll(() =>
        page.evaluate(() => document.querySelector('.dossier-main')!.scrollTop),
      )
      .toBeGreaterThan(0)
    expect(await page.evaluate(() => [window.scrollX, window.scrollY])).toEqual([0, 0])
  } finally {
    // ── Zero remnants: comments first, then the facet ────────────────────
    if (smokeId) {
      try {
        const ids: string[] = []
        for await (const ev of t.discuss.list(smokeId, null, null)) {
          if (ev.type === 'comment_list') for (const c of ev.comments) ids.push(c.id)
        }
        for (const cid of ids) {
          for await (const ev of t.discuss.delete(cid)) {
            if (ev.type === 'error') console.log('[smoke] comment delete failed:', ev.message)
          }
        }
      } catch (err) {
        console.log('[smoke] comment cleanup failed:', err)
      }
      try {
        for await (const ev of t.facet.delete(smokeId)) {
          if (ev.type === 'facet_deleted') console.log('[smoke] deleted', ev.id)
        }
      } catch (err) {
        console.log('[smoke] facet delete failed:', err)
      }
      // Prove the facet no longer resolves.
      let stillThere = false
      try {
        for await (const ev of t.facet.get(smokeId)) {
          if (ev.type === 'facet_detail') stillThere = true
        }
      } catch {
        /* a hard error also proves it's gone */
      }
      expect(stillThere).toBe(false)
    }
    t.done()
  }
})
