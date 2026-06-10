// Unit tests for the session-expiry classifier + retry queue
// (src/core/session.ts, defect ae351b42-586a-40d9-b83f-d52a787b7234).

import { describe, expect, test } from 'bun:test'
import {
  AuthRequiredError,
  errorFromTrakEvent,
  isAuthRequiredError,
  createSessionStore,
} from '../src/core/session'

// The backend's exact string, verified live 2026-06-09 via CLI probes.
const BACKEND_MSG = 'Authentication required: This method requires authentication'

describe('isAuthRequiredError', () => {
  test('matches the raw TrakEvent error item shape', () => {
    expect(isAuthRequiredError({ type: 'error', code: null, message: BACKEND_MSG })).toBe(true)
  })

  test('matches a plain Error carrying the backend message (store rethrow path)', () => {
    expect(isAuthRequiredError(new Error(BACKEND_MSG))).toBe(true)
  })

  test('matches PlexusError-shaped errors (extractData throw path: message, no code)', () => {
    const e = new Error(BACKEND_MSG) as Error & { code?: string; recoverable?: boolean }
    e.name = 'PlexusError'
    e.recoverable = false
    expect(isAuthRequiredError(e)).toBe(true)
  })

  test('matches the transport AuthenticationError by numeric -32001 code', () => {
    const e = new Error('RPC error -32001: Authentication required') as Error & { code: number }
    e.name = 'AuthenticationError'
    e.code = -32001
    expect(isAuthRequiredError(e)).toBe(true)
    // Even without the name, the code alone classifies.
    expect(isAuthRequiredError({ code: -32001, message: 'whatever' })).toBe(true)
    expect(isAuthRequiredError({ code: '-32001', message: 'whatever' })).toBe(true)
  })

  test('matches the PlexusRpcError message prefix when only the message survives', () => {
    expect(isAuthRequiredError(new Error('RPC error -32001: Authentication required'))).toBe(true)
  })

  test('matches our own AuthRequiredError (and survives re-wrapping by name)', () => {
    expect(isAuthRequiredError(new AuthRequiredError(BACKEND_MSG))).toBe(true)
    expect(isAuthRequiredError({ name: 'AuthRequiredError' })).toBe(true)
  })

  test('is case-insensitive on the message prefix', () => {
    expect(isAuthRequiredError(new Error('authentication required'))).toBe(true)
  })

  test('does NOT match authorization (forbidden) failures', () => {
    expect(isAuthRequiredError(new Error('Forbidden: you lack the admin role'))).toBe(false)
    expect(isAuthRequiredError({ type: 'error', code: null, message: 'permission denied' })).toBe(
      false,
    )
  })

  test('does NOT match other RPC codes, network errors, or non-errors', () => {
    expect(isAuthRequiredError({ code: -32602, message: 'Invalid parameters' })).toBe(false)
    expect(isAuthRequiredError(new Error('WebSocket connection failed'))).toBe(false)
    expect(isAuthRequiredError(new Error('Connection closed'))).toBe(false)
    expect(isAuthRequiredError(null)).toBe(false)
    expect(isAuthRequiredError(undefined)).toBe(false)
    expect(isAuthRequiredError('Authentication required')).toBe(false) // bare string: not an error shape
    expect(isAuthRequiredError(42)).toBe(false)
  })

  test('does not match a message merely CONTAINING the phrase mid-string', () => {
    expect(
      isAuthRequiredError(new Error('note text: Authentication required is what the server said')),
    ).toBe(false)
  })
})

describe('errorFromTrakEvent', () => {
  test('lifts auth-required events into AuthRequiredError', () => {
    const err = errorFromTrakEvent({ code: null, message: BACKEND_MSG })
    expect(err).toBeInstanceOf(AuthRequiredError)
    expect(err.message).toBe(BACKEND_MSG)
  })

  test('keeps other events as plain Error', () => {
    const err = errorFromTrakEvent({ code: null, message: 'facet not found' })
    expect(err).not.toBeInstanceOf(AuthRequiredError)
    expect(err.message).toBe('facet not found')
  })
})

describe('createSessionStore', () => {
  test('starts not-expired with an empty queue', () => {
    const s = createSessionStore()
    expect(s.expired()).toBe(false)
    expect(s.pendingCount()).toBe(0)
  })

  test('intercept on a non-auth error: returns false, no flag, no queue', () => {
    const s = createSessionStore()
    const handled = s.intercept(new Error('facet not found'), async () => {})
    expect(handled).toBe(false)
    expect(s.expired()).toBe(false)
    expect(s.pendingCount()).toBe(0)
  })

  test('intercept on an auth error: flips expired and parks the retry', () => {
    const s = createSessionStore()
    const handled = s.intercept(new AuthRequiredError(), async () => {})
    expect(handled).toBe(true)
    expect(s.expired()).toBe(true)
    expect(s.pendingCount()).toBe(1)
  })

  test('intercept without a retry still flips the flag (read-path backstop)', () => {
    const s = createSessionStore()
    expect(s.intercept(new Error(BACKEND_MSG))).toBe(true)
    expect(s.expired()).toBe(true)
    expect(s.pendingCount()).toBe(0)
  })

  test('restored() clears the flag and replays parked gestures FIFO', async () => {
    const s = createSessionStore()
    const ran: string[] = []
    s.intercept(new AuthRequiredError(), async () => {
      ran.push('note')
    })
    s.intercept(new AuthRequiredError(), async () => {
      ran.push('toggle')
    })
    expect(s.pendingCount()).toBe(2)

    await s.restored()
    expect(ran).toEqual(['note', 'toggle'])
    expect(s.expired()).toBe(false)
    expect(s.pendingCount()).toBe(0)
  })

  test('a retry that bounces on auth again re-parks itself and re-flags', async () => {
    const s = createSessionStore()
    let attempts = 0
    s.intercept(new AuthRequiredError(), async () => {
      attempts++
      throw new AuthRequiredError()
    })

    await s.restored()
    expect(attempts).toBe(1)
    expect(s.expired()).toBe(true) // re-flagged: the new token didn't take
    expect(s.pendingCount()).toBe(1) // gesture not lost

    // Second restore with a "working" run drains it... the same thunk throws
    // again; prove order/requeue stays stable rather than dropping.
    await s.restored()
    expect(attempts).toBe(2)
    expect(s.pendingCount()).toBe(1)
  })

  test('a retry failing with a NON-auth error is dropped (logged), not re-parked', async () => {
    const s = createSessionStore()
    s.intercept(new AuthRequiredError(), async () => {
      throw new Error('facet not found')
    })
    await s.restored()
    expect(s.expired()).toBe(false)
    expect(s.pendingCount()).toBe(0)
  })

  test('reset() drops the flag and the queue (logout path)', async () => {
    const s = createSessionStore()
    let ran = 0
    s.intercept(new AuthRequiredError(), async () => {
      ran++
    })
    s.reset()
    expect(s.expired()).toBe(false)
    expect(s.pendingCount()).toBe(0)
    await s.restored()
    expect(ran).toBe(0) // queue was actually emptied
  })

  test('markExpired() flips the flag without an error in hand', () => {
    const s = createSessionStore()
    s.markExpired()
    expect(s.expired()).toBe(true)
  })
})
