// Unit tests for the OIDC grant client (UT-W3 cutover):
// grant encoding, response classification, the legacy-fallback decision,
// and the claims→UserInfo mapping. Pure — no network, fetch is injected.

import { describe, test, expect } from 'bun:test'
import {
  encodePasswordGrant,
  encodeRefreshGrant,
  classifyGrantResponse,
  shouldFallBackToLegacy,
  requestGrant,
  decodeJwtClaims,
  userFromClaims,
  IDP_AUDIENCE,
  type FetchLike,
} from '../src/core/oidc'

// ─── grant encoding ─────────────────────────────────────────────────────────

describe('encodePasswordGrant', () => {
  test('RFC 6749 password grant with the trak audience by default', () => {
    const body = encodePasswordGrant('alice', 's3cret')
    const form = new URLSearchParams(body)
    expect(form.get('grant_type')).toBe('password')
    expect(form.get('username')).toBe('alice')
    expect(form.get('password')).toBe('s3cret')
    expect(form.get('audience')).toBe(IDP_AUDIENCE)
  })

  test('form-encodes reserved characters round-trippably', () => {
    const body = encodePasswordGrant('a&b=c', 'p @ss/wörd+', 'plexus:trak')
    const form = new URLSearchParams(body)
    expect(form.get('username')).toBe('a&b=c')
    expect(form.get('password')).toBe('p @ss/wörd+')
    expect(form.get('audience')).toBe('plexus:trak')
    // '+' in the password must be percent-encoded, not a literal space
    expect(body).toContain('w%C3%B6rd%2B')
  })

  test('explicit audience overrides the default', () => {
    const form = new URLSearchParams(encodePasswordGrant('a', 'b', 'plexus:other'))
    expect(form.get('audience')).toBe('plexus:other')
  })
})

describe('encodeRefreshGrant', () => {
  test('RFC 6749 refresh grant', () => {
    const form = new URLSearchParams(encodeRefreshGrant('deadbeef01'))
    expect(form.get('grant_type')).toBe('refresh_token')
    expect(form.get('refresh_token')).toBe('deadbeef01')
    expect(form.get('username')).toBeNull()
  })
})

// ─── classification + the fallback decision ─────────────────────────────────

describe('classifyGrantResponse', () => {
  test('200 with access_token → success, refresh + expiry captured', () => {
    const out = classifyGrantResponse(200, {
      access_token: 'jwt',
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: 'r1',
    })
    expect(out).toEqual({ kind: 'success', accessToken: 'jwt', refreshToken: 'r1', expiresIn: 3600 })
  })

  test('200 without refresh_token → success with null refresh', () => {
    const out = classifyGrantResponse(200, { access_token: 'jwt' })
    expect(out.kind).toBe('success')
    if (out.kind === 'success') {
      expect(out.refreshToken).toBeNull()
      expect(out.expiresIn).toBeNull()
    }
  })

  test('200 with no token → rejected (malformed idp), NOT fallback', () => {
    const out = classifyGrantResponse(200, { hello: 'world' })
    expect(out.kind).toBe('rejected')
    expect(shouldFallBackToLegacy(out)).toBe(false)
  })

  test('400 invalid_grant → rejected with the idp description', () => {
    const out = classifyGrantResponse(400, {
      error: 'invalid_grant',
      error_description: 'invalid credentials or refresh token',
    })
    expect(out).toEqual({
      kind: 'rejected',
      error: 'invalid_grant',
      description: 'invalid credentials or refresh token',
    })
  })

  test('5xx → rejected: a reachable idp must never silently fall back', () => {
    const out = classifyGrantResponse(500, { error: 'server_error', error_description: 'boom' })
    expect(out.kind).toBe('rejected')
    expect(shouldFallBackToLegacy(out)).toBe(false)
  })

  test('non-JSON / empty body still classifies on status', () => {
    const out = classifyGrantResponse(502, null)
    expect(out.kind).toBe('rejected')
    if (out.kind === 'rejected') expect(out.error).toBe('http_502')
  })
})

describe('requestGrant + shouldFallBackToLegacy', () => {
  const ok: FetchLike = async () => ({
    status: 200,
    json: async () => ({ access_token: 'jwt', refresh_token: 'r', expires_in: 3600 }),
  })
  const refused: FetchLike = async () => {
    throw new TypeError('fetch failed: connection refused')
  }
  const badCreds: FetchLike = async () => ({
    status: 400,
    json: async () => ({ error: 'invalid_grant', error_description: 'invalid credentials or refresh token' }),
  })

  test('success: no fallback, tokens surfaced', async () => {
    const out = await requestGrant(encodePasswordGrant('a', 'b'), { fetchFn: ok })
    expect(out.kind).toBe('success')
    expect(shouldFallBackToLegacy(out)).toBe(false)
  })

  test('connection refused → unreachable → FALL BACK to legacy', async () => {
    const out = await requestGrant(encodePasswordGrant('a', 'b'), { fetchFn: refused })
    expect(out.kind).toBe('unreachable')
    expect(shouldFallBackToLegacy(out)).toBe(true)
  })

  test('400 invalid_grant → rejected → surface as wrong password, NO fallback', async () => {
    const out = await requestGrant(encodePasswordGrant('a', 'wrong'), { fetchFn: badCreds })
    expect(out.kind).toBe('rejected')
    expect(shouldFallBackToLegacy(out)).toBe(false)
  })

  test('posts form-encoded to the token endpoint', async () => {
    let seen: { url: string; contentType: string; body: string } | null = null
    const spy: FetchLike = async (url, init) => {
      seen = { url, contentType: init.headers['Content-Type'], body: init.body }
      return { status: 200, json: async () => ({ access_token: 'jwt' }) }
    }
    await requestGrant(encodePasswordGrant('a', 'b'), { url: 'http://idp/oauth/token', fetchFn: spy })
    expect(seen!.url).toBe('http://idp/oauth/token')
    expect(seen!.contentType).toBe('application/x-www-form-urlencoded')
    expect(new URLSearchParams(seen!.body).get('grant_type')).toBe('password')
  })

  test('non-JSON response body does not throw', async () => {
    const htmlError: FetchLike = async () => ({
      status: 502,
      json: async () => {
        throw new SyntaxError('Unexpected token <')
      },
    })
    const out = await requestGrant(encodeRefreshGrant('r'), { fetchFn: htmlError })
    expect(out.kind).toBe('rejected')
    expect(shouldFallBackToLegacy(out)).toBe(false)
  })
})

// ─── claims → UserInfo ──────────────────────────────────────────────────────

function fakeJwt(claims: Record<string, unknown>): string {
  const b64url = (s: string) =>
    Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${b64url(JSON.stringify({ alg: 'RS256', kid: 'k1' }))}.${b64url(JSON.stringify(claims))}.sig`
}

describe('decodeJwtClaims', () => {
  test('decodes the payload of a well-formed JWT (incl. unicode)', () => {
    const claims = decodeJwtClaims(
      fakeJwt({ iss: 'http://127.0.0.1:4461', sub: 'u-1', org_id: 'hypermemetic', username: 'bën' }),
    )
    expect(claims).toMatchObject({ sub: 'u-1', org_id: 'hypermemetic', username: 'bën' })
  })

  test('garbage / non-JWT input → null, never throws', () => {
    expect(decodeJwtClaims('garbage.invalid.token')).toBeNull()
    expect(decodeJwtClaims('no-dots-at-all')).toBeNull()
    expect(decodeJwtClaims('')).toBeNull()
    expect(decodeJwtClaims('a.b.c.d')).toBeNull()
  })
})

describe('userFromClaims', () => {
  test('maps sub/username/org_id/roles', () => {
    const u = userFromClaims(
      { sub: 'u-1', username: 'alice', org_id: 'hypermemetic', roles: ['user', 7, 'admin'] },
      'typed-name',
    )
    expect(u).toEqual({
      id: 'u-1',
      username: 'alice',
      displayName: null,
      tenant: 'hypermemetic',
      roles: ['user', 'admin'],
    })
  })

  test('missing plexus-extension claims fall back to the typed username', () => {
    const u = userFromClaims({ sub: 'u-2' }, 'typed-name')
    expect(u.username).toBe('typed-name')
    expect(u.tenant).toBeNull()
    expect(u.roles).toEqual([])
  })

  test('null claims (undecodable token) still yields a usable header user', () => {
    const u = userFromClaims(null, 'typed-name')
    expect(u.username).toBe('typed-name')
    expect(u.id).toBe('')
  })
})
