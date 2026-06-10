// Playwright suite for the OIDC cutover login (UT-W3).
//
// Mode detection is per-login: the form first POSTs the plexus-idp
// password grant; only an UNREACHABLE idp falls back to trak's legacy
// identity.login. Two flows:
//   A. legacy fallback under an idp outage — POST-cutover reality (verified
//      live 2026-06-10): trak only accepts RS256 tokens, so the fallback's
//      HS256 token bounces on the authed identity probe and login fails
//      with an inline error instead of minting a fake session. The idp call
//      is aborted at the network layer to simulate the outage.
//   B. idp mode — SKIPPED unless plexus-idp is live on :4460/:4461.
//      Registers a throwaway idp user over RPC, logs in through the real
//      form, and asserts the token-ACQUISITION path only: RS256 token in
//      the legacy storage slots, refresh token kept, indicator "oidc".
//
// Assumes vite on :3300 (playwright.config.ts) and trak live on :44107.
// No trak writes at all in this suite.

import { test, expect, type Page } from '@playwright/test'

const IDP_HTTP = 'http://127.0.0.1:4461'
const IDP_WS = 'ws://127.0.0.1:4460'

/** Abort every request to the idp token endpoint at the network layer —
 *  indistinguishable from connection-refused as far as fetch() can tell. */
async function makeIdpUnreachable(page: Page): Promise<void> {
  await page.route('**/oauth/token', (route) => route.abort('connectionrefused'))
}

async function idpIsLive(): Promise<boolean> {
  try {
    const res = await fetch(`${IDP_HTTP}/.well-known/openid-configuration`)
    return res.ok
  } catch {
    return false
  }
}

/** Register a throwaway user in the idp over its Plexus RPC surface. */
async function registerIdpUser(username: string, password: string): Promise<void> {
  const { PlexusRpcClient } = await import('../src/lib/trak/transport')
  const { extractData } = await import('../src/lib/trak/rpc')
  const rpc = new PlexusRpcClient({ backend: 'idp', url: IDP_WS })
  try {
    let registered = false
    for await (const ev of extractData<{ type: string; message?: string }>(
      rpc.call('identity.register', { username, password, org_id: 'hypermemetic' }),
    )) {
      if (ev.type === 'user_registered') registered = true
      if (ev.type === 'error') throw new Error(`idp register failed: ${ev.message}`)
    }
    if (!registered) throw new Error('idp register yielded no user_registered event')
  } finally {
    rpc.disconnect()
  }
}

// ─── flow A: legacy fallback under an idp outage (post-cutover) ─────────────

test('flow A: idp unreachable → legacy fallback cannot mint a session (trak is RS256-only), inline error', async ({
  page,
}) => {
  await makeIdpUnreachable(page)
  await page.goto('/')

  const username = page.getByPlaceholder(/username/i)
  await expect(username).toBeVisible({ timeout: 10000 })

  // Wrong password surfaces inline exactly as before (from the legacy path).
  await username.fill('ben')
  await page.getByPlaceholder(/password/i).fill('definitely-wrong')
  await page.getByRole('button', { name: /login/i }).click()
  await expect(page.locator('.login-form .error')).toBeVisible({ timeout: 15000 })

  // Correct credentials reach the fallback, which mints an HS256 token —
  // but post-cutover trak rejects it on the authed identity probe, so the
  // app surfaces an inline error and STAYS logged out (no fake session).
  await page.getByPlaceholder(/password/i).fill('test123')
  await page.getByRole('button', { name: /login/i }).click()
  await expect(page.locator('.login-form .error')).toBeVisible({ timeout: 15000 })
  await expect(page.locator('.app-header')).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('trak.token'))).toBeNull()
  await page.screenshot({ path: 'tests/screenshots/oidc-flowA-legacy-fallback.png' })
})

// ─── flow B: idp mode (requires a live plexus-idp) ──────────────────────────

test('flow B: idp live → password grant, RS256 token stored, indicator "oidc"', async ({
  page,
}) => {
  test.skip(!(await idpIsLive()), `plexus-idp not live on ${IDP_HTTP} — boot it to run this flow`)

  const throwaway = `ui-oidc-smoke-${Date.now()}`
  const password = 'smoke-pass-1'
  await registerIdpUser(throwaway, password)

  await page.goto('/')
  await page.getByPlaceholder(/username/i).fill(throwaway)
  await page.getByPlaceholder(/password/i).fill(password)
  await page.getByRole('button', { name: /login/i }).click()

  // Logged-in header with the oidc indicator. (Reads are anonymous-allowed,
  // so the DAG renders; trak's acceptance of the RS256 token is explicitly
  // out of scope pre-cutover.)
  const user = page.locator('.app-header .user')
  await expect(user).toBeVisible({ timeout: 15000 })
  await expect(user).toHaveAttribute('data-auth-mode', 'oidc')
  await expect(user).toHaveAttribute('title', 'auth: oidc')
  await expect(user).toHaveText(throwaway)

  // The RS256 access token landed exactly where the trak token lives…
  const stored = await page.evaluate(() => ({
    token: localStorage.getItem('trak.token'),
    refresh: localStorage.getItem('trak.refresh'),
    mode: localStorage.getItem('trak.authMode'),
    cookie: document.cookie,
  }))
  expect(stored.mode).toBe('oidc')
  expect(stored.refresh).toBeTruthy()
  expect(stored.token).toBeTruthy()
  expect(stored.cookie).toContain('access_token=')
  // …and it really is an RS256 JWT from the idp.
  const header = JSON.parse(Buffer.from(stored.token!.split('.')[0], 'base64').toString('utf8'))
  expect(header.alg).toBe('RS256')
  const claims = JSON.parse(Buffer.from(stored.token!.split('.')[1], 'base64').toString('utf8'))
  expect(claims.aud).toBe('plexus:trak')
  expect(claims.org_id).toBe('hypermemetic')
  expect(claims.username).toBe(throwaway)
  await page.screenshot({ path: 'tests/screenshots/oidc-flowB-idp-mode.png' })
})
