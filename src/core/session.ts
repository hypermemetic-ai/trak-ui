// Session-expiry detection + retry queue.
// Defect ae351b42-586a-40d9-b83f-d52a787b7234: trak reads are anonymous-
// allowed, so a stale token still renders the entire DAG and the UI LOOKS
// logged in — only an authed call can prove the session. When any authed
// call bounces with the backend's auth-required error, the app flips ONE
// global `expired` flag (the session banner) and parks the failed user
// gesture; a successful re-login replays the queue, so a typed note posts
// without retyping and a toggled switch lands without re-clicking.
//
// The classifier + queue live here, framework-light (solid signals only,
// no components), and are covered by bun unit tests (tests/session.test.ts).

import { createSignal, type Accessor } from 'solid-js'

/** JSON-RPC code plexus-core assigns to "Authentication required" — the
 *  transport surfaces it as PlexusRpcError/AuthenticationError with a
 *  numeric `code` (see src/lib/trak/transport.ts REQ-7). */
const AUTH_RPC_CODE = -32001

/** The backend's auth-required message, verified live 2026-06-09:
 *  "Authentication required: This method requires authentication".
 *  Stream-item errors carry it verbatim; PlexusError keeps it; store code
 *  that rethrows `new Error(ev.message)` keeps it too. */
const AUTH_MESSAGE_RE = /^authentication required/i

/** PlexusRpcError prefixes "RPC error <code>: " onto its message. */
const AUTH_RPC_MESSAGE_RE = /^rpc error -32001:/i

/** Typed marker for auth-required failures raised by our own store code
 *  (built from TrakEvent error items via errorFromTrakEvent). */
export class AuthRequiredError extends Error {
  constructor(message = 'Authentication required') {
    super(message)
    this.name = 'AuthRequiredError'
  }
}

/**
 * Classify anything thrown (or any error-shaped event) as auth-required.
 *
 * Matches, in order of specificity:
 *  - our own AuthRequiredError (by name, so it survives realm boundaries)
 *  - the transport's AuthenticationError / any error with code -32001
 *    (numeric or stringified)
 *  - TrakEvent error items / PlexusError / plain Errors whose message starts
 *    with "Authentication required"
 *  - PlexusRpcError's "RPC error -32001: …" message shape
 *
 * Deliberately does NOT match authorization failures (forbidden / permission
 * denied) — those mean "logged in but not allowed", a different banner.
 */
export function isAuthRequiredError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const e = err as { code?: unknown; message?: unknown; name?: unknown }
  if (e.name === 'AuthRequiredError' || e.name === 'AuthenticationError') return true
  if (typeof e.code === 'number' && e.code === AUTH_RPC_CODE) return true
  if (typeof e.code === 'string' && e.code === String(AUTH_RPC_CODE)) return true
  if (typeof e.message === 'string') {
    if (AUTH_MESSAGE_RE.test(e.message)) return true
    if (AUTH_RPC_MESSAGE_RE.test(e.message)) return true
  }
  return false
}

/** Lift a TrakEvent error item into a typed Error, preserving auth-required
 *  classification (the generated clients yield these as stream events). */
export function errorFromTrakEvent(ev: { code?: string | null; message: string }): Error {
  return isAuthRequiredError(ev) ? new AuthRequiredError(ev.message) : new Error(ev.message)
}

/** A parked user gesture. Retries are expected to self-handle their errors
 *  (call intercept again on auth failure, surface anything else in their own
 *  UI) — restored() only catches as a defensive backstop. */
export type RetryAction = () => Promise<void>

export interface SessionStore {
  /** True when an authed call bounced — drives the app-level banner. */
  expired: Accessor<boolean>
  /** Number of user gestures parked for replay after re-login. */
  pendingCount: Accessor<number>
  /** If err is auth-required: park the retry (when given), flip expired,
   *  return true (handled — do NOT render the raw message inline). */
  intercept(err: unknown, retry?: RetryAction): boolean
  /** Flip the flag without an error in hand (boot-time stale token). */
  markExpired(): void
  /** Re-auth succeeded: clear the flag, replay parked gestures FIFO.
   *  A retry that bounces on auth again re-parks itself and re-flags. */
  restored(): Promise<void>
  /** Logout / fresh login: drop the flag and the queue. */
  reset(): void
}

export function createSessionStore(): SessionStore {
  const [expired, setExpired] = createSignal(false)
  const [pendingCount, setPendingCount] = createSignal(0)
  let queue: RetryAction[] = []

  const intercept = (err: unknown, retry?: RetryAction): boolean => {
    if (!isAuthRequiredError(err)) return false
    if (retry) {
      queue.push(retry)
      setPendingCount(queue.length)
    }
    setExpired(true)
    return true
  }

  const restored = async (): Promise<void> => {
    setExpired(false)
    const parked = queue
    queue = []
    setPendingCount(0)
    for (const run of parked) {
      try {
        await run()
      } catch (err) {
        // Backstop only — call sites pass self-handling attempts. An auth
        // bounce re-parks the action (order preserved: re-parks append in
        // the original iteration order).
        if (!intercept(err, run)) console.error('[session] queued retry failed:', err)
      }
    }
  }

  return {
    expired,
    pendingCount,
    intercept,
    markExpired: () => setExpired(true),
    restored,
    reset: () => {
      queue = []
      setPendingCount(0)
      setExpired(false)
    },
  }
}
