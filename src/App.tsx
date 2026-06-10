import { createSignal, createMemo, Show, onMount, onCleanup } from 'solid-js'
import { connect, type TrakConnection } from './core/connection'
import {
  loadAuth,
  saveAuth,
  clearAuth,
  setAuthCookie,
  type AuthState,
} from './core/auth'
import {
  createSessionStore,
  isAuthRequiredError,
  errorFromTrakEvent,
} from './core/session'
import { createWorkloadStore } from './core/workload-store'
import type { UserInfo } from './core/types'
import type { TrakEvent } from './lib/trak/refs/types'
import { LoginForm } from './components/LoginForm'
import { DagView } from './components/DagView'
import { DagPanel } from './components/DagPanel'

// Same-origin WebSocket via the vite proxy — see vite.config.ts. This puts
// the WS on the page's origin so the access_token cookie flows on upgrade.
// In production replace with the production proxy URL.
const TRAK_URL =
  typeof window !== 'undefined'
    ? `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/trak`
    : 'ws://127.0.0.1:44107'

/** Authed identity probe. Reads on trak are anonymous-allowed, so a stale
 *  token still renders everything — only this call proves the session
 *  (defect ae351b42-586a-40d9-b83f-d52a787b7234). Throws AuthRequiredError
 *  (classifiable) when the token is dead. */
async function fetchUserInfo(c: TrakConnection): Promise<UserInfo | null> {
  let user: UserInfo | null = null
  for await (const ev of c.identity.me() as AsyncGenerator<TrakEvent>) {
    if (ev.type === 'user_info') {
      user = {
        id: ev.userId,
        username: ev.username,
        displayName: ev.displayName,
        tenant: ev.tenant,
        roles: ev.roles,
      }
    } else if (ev.type === 'error') {
      throw errorFromTrakEvent(ev)
    }
  }
  return user
}

export function App() {
  const [auth, setAuth] = createSignal<AuthState>({
    token: null,
    refreshToken: null,
    user: null,
  })
  const [conn, setConn] = createSignal<TrakConnection | null>(null)
  const [bootError, setBootError] = createSignal<string | null>(null)
  // True while a stored token is being validated against identity.me on
  // boot — the app renders neither logged-in nor the login form until the
  // session is proven one way or the other.
  const [validating, setValidating] = createSignal(false)

  const session = createSessionStore()

  onMount(() => {
    const stored = loadAuth()
    if (!stored.token) return
    // Browser uses the same-origin cookie store on WS upgrade.
    setAuthCookie(stored.token)
    let c: TrakConnection
    try {
      c = connect(TRAK_URL, stored.token)
    } catch (err) {
      setBootError(err instanceof Error ? err.message : String(err))
      return
    }
    // Truthful session on load: prove the token with an authed call before
    // rendering as logged-in. Anonymous reads succeeding proves nothing.
    setValidating(true)
    void (async () => {
      try {
        const user = await fetchUserInfo(c)
        setAuth({ ...stored, user: user ?? stored.user })
        setConn(c)
      } catch (err) {
        if (isAuthRequiredError(err)) {
          // Stale token: show the logged-out state immediately, don't pretend.
          c.disconnect()
          clearAuth()
        } else {
          // Backend unreachable etc. — surface it, but let the app render
          // so reads (anonymous-tolerant) can still come up.
          setAuth(stored)
          setConn(c)
          setBootError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        setValidating(false)
      }
    })()
  })

  onCleanup(() => {
    conn()?.disconnect()
  })

  /** Issue identity.login over a throwaway unauthed connection and return
   *  the full credential set (fetching user info separately if the login
   *  stream didn't include it). Shared by full login and banner re-login. */
  const acquireSession = async (
    username: string,
    password: string,
  ): Promise<{ token: string; refresh: string | null; user: UserInfo | null }> => {
    const tmp = connect(TRAK_URL)
    try {
      let token: string | null = null
      let refresh: string | null = null
      let user: UserInfo | null = null

      for await (const ev of tmp.identity.login(password, username) as AsyncGenerator<TrakEvent>) {
        if (ev.type === 'login_success') {
          token = ev.accessToken
          refresh = ev.refreshToken
        } else if (ev.type === 'user_info') {
          user = {
            id: ev.userId,
            username: ev.username,
            displayName: ev.displayName,
            tenant: ev.tenant,
            roles: ev.roles,
          }
        } else if (ev.type === 'error') {
          throw new Error(ev.message)
        }
      }

      if (!token) throw new Error('login did not return an access token')
      setAuthCookie(token)

      // If the server didn't include user_info in the login stream, fetch it.
      if (!user) {
        const authed = connect(TRAK_URL, token)
        try {
          user = await fetchUserInfo(authed)
        } finally {
          authed.disconnect()
        }
      }

      return { token, refresh, user }
    } finally {
      tmp.disconnect()
    }
  }

  const handleLogin = async (username: string, password: string): Promise<void> => {
    const { token, refresh, user } = await acquireSession(username, password)
    saveAuth(token, refresh, user)
    setAuth({ token, refreshToken: refresh, user })
    session.reset()

    // Replace connection
    conn()?.disconnect()
    setConn(connect(TRAK_URL, token))
  }

  /** Banner re-login: swap the token UNDER the existing connection (the
   *  cookie is updated first, setToken cycles the socket), then replay the
   *  parked gestures. The store and all panel state — including a typed
   *  note — survive untouched. */
  const handleRelogin = async (username: string, password: string): Promise<void> => {
    const { token, refresh, user } = await acquireSession(username, password)
    saveAuth(token, refresh, user)
    setAuth({ token, refreshToken: refresh, user })
    conn()?.setToken(token)
    await session.restored()
  }

  // Recreate the store whenever the connection changes (login / logout /
  // reconnect). Exposed as window.__trakStore (+ conn/session) for
  // Playwright, so tests can drive selection/expansion/session directly.
  const store = createMemo(() => {
    const c = conn()
    const s = c ? createWorkloadStore(c, session) : null
    if (typeof window !== 'undefined') {
      const w = window as unknown as Record<string, unknown>
      w.__trakStore = s
      w.__trakConn = c
      w.__trakSession = session
    }
    return s
  })

  const handleLogout = () => {
    conn()?.disconnect()
    setConn(null)
    clearAuth()
    session.reset()
    setAuth({ token: null, refreshToken: null, user: null })
  }

  return (
    <div class="app">
      <Show when={bootError()}>
        <div class="banner error">{bootError()}</div>
      </Show>
      <Show
        when={auth().token && conn() && store()}
        fallback={
          <Show
            when={!validating()}
            fallback={<p class="meta session-checking">checking session…</p>}
          >
            <LoginForm onLogin={handleLogin} />
          </Show>
        }
      >
        <Show when={session.expired()}>
          <div class="banner session-expired" role="alert">
            <span class="session-expired-msg">Session expired — sign in again</span>
            <Show when={session.pendingCount() > 0}>
              <span class="session-expired-pending">
                {session.pendingCount()} pending action
                {session.pendingCount() === 1 ? '' : 's'} will retry after sign-in
              </span>
            </Show>
            <LoginForm compact onLogin={handleRelogin} />
          </div>
        </Show>
        <header class="app-header">
          <span class="brand">trak · workload</span>
          <button
            type="button"
            class="dag-refresh"
            title="reload the workload tree"
            disabled={store()!.loading()}
            onClick={() => void store()!.refresh()}
          >
            {store()!.loading() ? 'refreshing…' : '↻ refresh'}
          </button>
          <label class="dag-show-archived">
            <input
              type="checkbox"
              checked={store()!.showArchived()}
              onChange={(e) => store()!.setShowArchived(e.currentTarget.checked)}
            />
            show archived
          </label>
          <Show when={store()!.edgesLoading()}>
            <span class="meta">loading edges…</span>
          </Show>
          <span class="user">{auth().user?.username ?? ''}</span>
          <button type="button" class="logout" onClick={handleLogout}>
            logout
          </button>
        </header>
        <main class="dag-main">
          <DagView store={store()!} />
          <DagPanel store={store()!} conn={conn()!} />
        </main>
      </Show>
    </div>
  )
}
