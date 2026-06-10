// Playwright suite for session-expiry handling
// (defect ae351b42-586a-40d9-b83f-d52a787b7234).
//
// A stale token used to masquerade as logged-in: reads are anonymous-
// allowed so the DAG rendered, while authed writes died inline with the
// raw backend string. These flows prove the fix end to end:
//   A. expired session + add-note → amber banner (no raw string), typed
//      text survives, banner re-login auto-retries → the note POSTS
//   B. cold-load with a garbage token → truthful logged-out state
//   C. machine-request toggle under an expired session → same banner path,
//      toggle lands after re-login
//
// Write flows run against a throwaway smoke facet under TRAK-EXEC, created
// and deleted here — the ONLY trak writes outside the flows themselves.
//
// Assumes vite on :3300 (playwright.config.ts) and trak live on :44107.

import { test, expect, type Page } from '@playwright/test'

const SMOKE_TITLE = 'SESSION-FIX-SMOKE — safe to delete'
const TRAK_EXEC_ID = '47d963e8-a4ab-4efc-a80b-543b2630c21b'
const RAW_AUTH_STRING = 'Authentication required'
const NOTE_TEXT = 'session-fix smoke note — must post after banner re-login'

// ─── helpers (same conventions as dag.spec.ts) ──────────────────────────────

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
}

/** Node-side RPC client (same transport the app uses, over the Node ws). */
async function rpcClients() {
  const { PlexusRpcClient } = await import('../src/lib/trak/transport')
  const { createFacetClient } = await import('../src/lib/trak/facet/client')
  const { createDiscussClient } = await import('../src/lib/trak/discuss/client')

  const url = 'ws://127.0.0.1:44107'
  // Node-side auth ALSO goes through the idp: trak rejects HS256 tokens
  // post-cutover, so identity.login can no longer mint usable credentials.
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

/**
 * Simulate server-side token expiry WITHOUT reloading: corrupt every
 * client-side trace of the session, then cycle the live WS (it was authed
 * at upgrade time) so the next call rides an unauthenticated upgrade —
 * exactly the live-defect posture: reads keep working, authed calls bounce.
 */
async function expireSession(page: Page): Promise<void> {
  // Post-cutover the session is OIDC-mode with a live refresh token, so the
  // refresh-first expiry path would silently renew and the banner under test
  // would never prompt. Block the idp for the duration of the episode — the
  // refresh grant fails like an idp outage and the banner falls through to
  // its login form (reloginViaBanner unblocks first).
  await page.route('**/oauth/token', (route) => route.abort('connectionrefused'))
  await page.evaluate(() => {
    localStorage.setItem('trak.token', 'garbage.invalid.token')
    document.cookie = 'access_token=; path=/; max-age=0; SameSite=Lax'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(window as any).__trakConn.setToken(null)
  })
}

/** Re-login through the session-expired banner's compact form. */
async function reloginViaBanner(page: Page): Promise<void> {
  await page.unroute('**/oauth/token') // idp reachable again
  const banner = page.locator('.banner.session-expired')
  await banner.getByPlaceholder(/username/i).fill('ben')
  await banner.getByPlaceholder(/password/i).fill('test123')
  await banner.getByRole('button', { name: /login/i }).click()
  await expect(banner).toHaveCount(0, { timeout: 15000 })
}

// ─── flows A + C: expired-session writes through the real UI ────────────────

test('flows A+C: expired session — banner, no raw error, retry posts the note and lands the toggle', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))
  const t = await rpcClients()

  // The ONE sanctioned write outside the flows: the throwaway smoke facet.
  let smokeId: string | null = null
  for await (const ev of t.facet.create(SMOKE_TITLE, 'session smoke body', TRAK_EXEC_ID, 'pending')) {
    if (ev.type === 'facet_created') smokeId = ev.facet.id
  }
  expect(smokeId).toBeTruthy()
  console.log('[smoke] created', smokeId, 'under TRAK-EXEC')

  try {
    await boot(page)
    // Pull the just-created facet into the tree, then select it (the panel
    // is ?sel=-driven; the facet need not be expanded into view).
    await page.locator('.dag-refresh').click()
    await expect
      .poll(
        () =>
          page.evaluate(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (sid) => !!(window as any).__trakStore?.node(sid),
            smokeId,
          ),
        { timeout: 20000 },
      )
      .toBe(true)
    await page.evaluate(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (sid) => (window as any).__trakStore.setSelected(sid),
      smokeId,
    )
    const panel = page.locator('.dag-panel')
    await expect(panel.locator('.dag-panel-title')).toContainText('SESSION-FIX-SMOKE')
    const textarea = panel.locator('.dag-note-compose textarea')
    await expect(textarea).toBeVisible()

    // ── Flow A: expire, type a note, submit ─────────────────────────────
    await expireSession(page)
    await textarea.fill(NOTE_TEXT)
    await panel.getByRole('button', { name: 'add note' }).click()

    // The app-level banner appears…
    const banner = page.locator('.banner.session-expired')
    await expect(banner).toBeVisible({ timeout: 15000 })
    await expect(banner).toContainText('Session expired — sign in again')
    await expect(banner).toContainText('1 pending action')
    // …the raw backend string is NOWHERE on the page…
    await expect(page.getByText(RAW_AUTH_STRING)).toHaveCount(0)
    // …and the typed note survived in the textarea.
    await expect(textarea).toHaveValue(NOTE_TEXT)
    await page.screenshot({ path: 'tests/screenshots/session-flowA-banner.png' })

    // Re-login through the banner → the parked gesture replays.
    await reloginViaBanner(page)
    await expect
      .poll(
        async () => {
          for await (const ev of t.discuss.list(smokeId!, null, null)) {
            if (ev.type === 'comment_list')
              return ev.comments.some((c) => c.body === NOTE_TEXT) ? ev.total : 0
          }
          return 0
        },
        { timeout: 15000 },
      )
      .toBe(1)
    console.log('[flow A] note posted after re-login, verified over RPC')
    // The retried gesture completed its normal follow-up: draft cleared,
    // note rendered in the list.
    await expect(textarea).toHaveValue('', { timeout: 15000 })
    await expect(panel.locator('.dag-note')).toHaveCount(1)
    await expect(page.getByText(RAW_AUTH_STRING)).toHaveCount(0)

    // ── Flow C: machine-request toggle under an expired session ─────────
    // Live-backend caveat (verified 2026-06-09): facet.update is currently
    // ANONYMOUS-ALLOWED — only discuss.comment rejects — so an expired
    // session cannot elicit the auth error for this path from the backend
    // itself. Inject the exact backend error item ONCE at the transport
    // seam; the click → store → classifier → banner → re-login → replay
    // chain runs for real, and the replayed call hits the real backend.
    await expireSession(page)
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const conn = (window as any).__trakConn
      const original = conn.rpc.call.bind(conn.rpc)
      conn.rpc.call = (method: string, params?: unknown) => {
        if (method === 'facet.update') {
          conn.rpc.call = original // one-shot: the retry goes to the backend
          return (async function* () {
            yield {
              type: 'error',
              message: 'Authentication required: This method requires authentication',
              recoverable: false,
            }
          })()
        }
        return original(method, params)
      }
    })
    await panel.locator('.dag-machine-row input').click()
    await expect(banner).toBeVisible({ timeout: 15000 })
    await expect(page.getByText(RAW_AUTH_STRING)).toHaveCount(0)

    await reloginViaBanner(page)
    await expect
      .poll(
        async () => {
          for await (const ev of t.facet.get(smokeId!)) {
            if (ev.type === 'facet_detail')
              return (ev.facet.meta as Record<string, unknown>)['machineRequest'] === true
          }
          return null
        },
        { timeout: 15000 },
      )
      .toBe(true)
    console.log('[flow C] machine-request landed after re-login, verified over RPC')
    await page.screenshot({ path: 'tests/screenshots/session-flowA-retried.png' })
  } finally {
    // Delete the throwaway facet regardless of outcome, then prove zero
    // remnants: get fails, grep by title finds nothing.
    if (smokeId) {
      for await (const ev of t.facet.delete(smokeId)) {
        if (ev.type === 'facet_deleted') console.log('[smoke] deleted', ev.id)
      }
      let gone = false
      try {
        for await (const ev of t.facet.get(smokeId)) {
          if (ev.type === 'error') gone = true
        }
      } catch {
        gone = true
      }
      expect(gone).toBe(true)
      let remnants = 0
      for await (const ev of t.facet.grep('SESSION-FIX-SMOKE', null, null)) {
        if (ev.type === 'search_result') remnants++
      }
      expect(remnants).toBe(0)
      console.log('[smoke] zero remnants confirmed')
    }
    t.done()
  }
})

// ─── flow B: truthful session on load ───────────────────────────────────────

test('flow B: cold-load with a garbage token shows the logged-out state, not a fake session', async ({
  page,
}) => {
  // Seed a garbage token BEFORE the app boots — the old behavior rendered
  // the whole DAG as if logged in (reads are anonymous-allowed).
  await page.addInitScript(() => {
    localStorage.setItem('trak.token', 'garbage.invalid.token')
    localStorage.setItem(
      'trak.user',
      JSON.stringify({ id: 'fake', username: 'ben' }),
    )
    document.cookie = 'access_token=garbage.invalid.token; path=/; SameSite=Lax'
  })
  await page.goto('/')

  // identity.me bounces → logged-out state, no header, no DAG-as-logged-in.
  await expect(page.locator('.login-form')).toBeVisible({ timeout: 15000 })
  await expect(page.locator('.app-header')).toHaveCount(0)
  await expect(page.getByText(RAW_AUTH_STRING)).toHaveCount(0)
  // The dead token was actually evicted, not kept around.
  expect(await page.evaluate(() => localStorage.getItem('trak.token'))).toBeNull()
  await page.screenshot({ path: 'tests/screenshots/session-flowB-logged-out.png' })
})
