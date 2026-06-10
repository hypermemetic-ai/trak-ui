// OIDC password/refresh grants against plexus-idp (UT-W3 cutover).
//
// Pure TS + fetch — no framework imports; the grant encoding and the
// fallback decision are unit-tested under bun (tests/oidc.test.ts).
//
// Mode detection happens at LOGIN TIME, not config: the login form first
// attempts the idp password grant; only if the idp is *unreachable*
// (connection refused — the pre-cutover reality) does the app fall back to
// trak's legacy `identity.login`. A reachable idp that rejects the
// credentials (400 invalid_grant) surfaces as a wrong-password error — it
// must NOT silently fall back, or the cutover would mask bad credentials.

import type { UserInfo } from './types'

// Vite injects VITE_*-prefixed vars; under bun test import.meta.env is the
// process env. The cast keeps both happy without depending on vite/client.
const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {}

/** plexus-idp token endpoint (RFC 6749). Default = the idp's default HTTP
 *  port; override with VITE_IDP_TOKEN_URL for non-default deployments. */
export const IDP_TOKEN_URL = env.VITE_IDP_TOKEN_URL ?? 'http://localhost:4461/oauth/token'

/** Audience requested for issued tokens (Auth0 convention) — trak's. */
export const IDP_AUDIENCE = env.VITE_IDP_AUDIENCE ?? 'plexus:trak'

/** How the current session's token was acquired. Drives the header
 *  indicator and the refresh-first behavior of the expiry banner. */
export type AuthMode = 'oidc' | 'legacy'

// ─── grant encoding ─────────────────────────────────────────────────────────

/** RFC 6749 §4.3 resource-owner password grant, form-encoded. */
export function encodePasswordGrant(
  username: string,
  password: string,
  audience: string = IDP_AUDIENCE,
): string {
  const form = new URLSearchParams()
  form.set('grant_type', 'password')
  form.set('username', username)
  form.set('password', password)
  form.set('audience', audience)
  return form.toString()
}

/** RFC 6749 §6 refresh grant. The idp rotates the presented token
 *  (single-use), so the caller MUST store the returned refresh_token. */
export function encodeRefreshGrant(refreshToken: string): string {
  const form = new URLSearchParams()
  form.set('grant_type', 'refresh_token')
  form.set('refresh_token', refreshToken)
  return form.toString()
}

// ─── grant outcome + fallback decision ──────────────────────────────────────

export type GrantOutcome =
  /** Token issued. refreshToken is null only if the idp omitted it. */
  | { kind: 'success'; accessToken: string; refreshToken: string | null; expiresIn: number | null }
  /** Network-level failure (connection refused / DNS / CORS-blocked):
   *  the idp did not answer. THE ONLY case that falls back to legacy. */
  | { kind: 'unreachable'; detail: string }
  /** The idp answered with an OAuth error (invalid_grant et al.) — the
   *  idp is live and authoritative; surface, never fall back. */
  | { kind: 'rejected'; error: string; description: string }

/** Fall back to trak's legacy identity.login ONLY when the idp never
 *  answered. Any HTTP response — including 5xx — means the idp is deployed,
 *  and silently falling back would mask its errors during the cutover. */
export function shouldFallBackToLegacy(
  outcome: GrantOutcome,
): outcome is Extract<GrantOutcome, { kind: 'unreachable' }> {
  return outcome.kind === 'unreachable'
}

/** Classify an HTTP response from the token endpoint. Pure — unit-tested
 *  separately from the fetch plumbing. */
export function classifyGrantResponse(status: number, body: unknown): GrantOutcome {
  const b = (body ?? {}) as Record<string, unknown>
  if (status === 200 && typeof b.access_token === 'string') {
    return {
      kind: 'success',
      accessToken: b.access_token,
      refreshToken: typeof b.refresh_token === 'string' ? b.refresh_token : null,
      expiresIn: typeof b.expires_in === 'number' ? b.expires_in : null,
    }
  }
  if (status === 200) {
    return { kind: 'rejected', error: 'invalid_response', description: 'token response had no access_token' }
  }
  return {
    kind: 'rejected',
    error: typeof b.error === 'string' ? b.error : `http_${status}`,
    description:
      typeof b.error_description === 'string'
        ? b.error_description
        : `token endpoint returned HTTP ${status}`,
  }
}

/** Minimal fetch shape so tests can inject a fake without DOM lib types. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ status: number; json(): Promise<unknown> }>

/** POST a pre-encoded grant to the token endpoint and classify the result.
 *  Never throws: network failures become `unreachable` (the fallback
 *  signal), everything else is an explicit outcome. */
export async function requestGrant(
  body: string,
  opts: { url?: string; fetchFn?: FetchLike } = {},
): Promise<GrantOutcome> {
  const url = opts.url ?? IDP_TOKEN_URL
  const fetchFn = opts.fetchFn ?? (fetch as unknown as FetchLike)
  let res: { status: number; json(): Promise<unknown> }
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    })
  } catch (err) {
    // fetch rejects (TypeError) only on network-level failure — connection
    // refused, DNS, CORS-blocked. HTTP error statuses resolve normally.
    return { kind: 'unreachable', detail: err instanceof Error ? err.message : String(err) }
  }
  let json: unknown = null
  try {
    json = await res.json()
  } catch {
    // non-JSON body — classify on status alone
  }
  return classifyGrantResponse(res.status, json)
}

// ─── JWT claims → UserInfo ──────────────────────────────────────────────────

/** Decode a JWT payload WITHOUT verification — display only. Verification
 *  is the backend's job; the UI only needs sub/username/org_id/roles for
 *  the header. Pre-cutover trak won't accept the RS256 token, so the user
 *  info must come from the token itself, not an authed identity.me call. */
export function decodeJwtClaims(token: string): Record<string, unknown> | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const json = decodeURIComponent(
      atob(b64)
        .split('')
        .map((c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0'))
        .join(''),
    )
    const claims = JSON.parse(json) as unknown
    return claims !== null && typeof claims === 'object' ? (claims as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Build the header's UserInfo from idp token claims. `username` and
 *  `roles` are plexus extensions (optional per UT-2); fall back to the
 *  username the user just typed. */
export function userFromClaims(
  claims: Record<string, unknown> | null,
  fallbackUsername: string,
): UserInfo {
  const c = claims ?? {}
  return {
    id: typeof c.sub === 'string' ? c.sub : '',
    username: typeof c.username === 'string' ? c.username : fallbackUsername,
    displayName: null,
    tenant: typeof c.org_id === 'string' ? c.org_id : null,
    roles: Array.isArray(c.roles) ? c.roles.filter((r): r is string => typeof r === 'string') : [],
  }
}
