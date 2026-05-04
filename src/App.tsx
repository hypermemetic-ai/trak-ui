import { createSignal, createMemo, Show, onMount, onCleanup } from 'solid-js'
import { connect, type TrakConnection } from './core/connection'
import {
  loadAuth,
  saveAuth,
  clearAuth,
  setAuthCookie,
  type AuthState,
} from './core/auth'
import { createScopeStore } from './core/scope-store'
import type { UserInfo } from './core/types'
import type { TrakEvent } from './lib/trak/refs/types'
import { LoginForm } from './components/LoginForm'
import { ScopeView } from './components/ScopeView'

// Same-origin WebSocket via the vite proxy — see vite.config.ts. This puts
// the WS on the page's origin (localhost:3000) so the access_token cookie
// flows on upgrade. In production replace with the production proxy URL.
const TRAK_URL =
  typeof window !== 'undefined'
    ? `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/trak`
    : 'ws://127.0.0.1:44107'

export function App() {
  const [auth, setAuth] = createSignal<AuthState>({
    token: null,
    refreshToken: null,
    user: null,
  })
  const [conn, setConn] = createSignal<TrakConnection | null>(null)
  const [bootError, setBootError] = createSignal<string | null>(null)

  onMount(() => {
    const stored = loadAuth()
    setAuth(stored)
    if (stored.token) {
      // Browser uses the same-origin cookie store on WS upgrade.
      setAuthCookie(stored.token)
      try {
        setConn(connect(TRAK_URL, stored.token))
      } catch (err) {
        setBootError(err instanceof Error ? err.message : String(err))
      }
    }
  })

  onCleanup(() => {
    conn()?.disconnect()
  })

  const handleLogin = async (username: string, password: string): Promise<void> => {
    // Use a temporary unauthed connection to issue the login call, then swap
    // to a fresh authed connection once we have the token.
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

      // If the server didn't include user_info in the login stream, fetch it.
      if (!user) {
        // Need an authed connection to call identity.me
        const authed = connect(TRAK_URL, token)
        setAuthCookie(token)
        try {
          for await (const ev of authed.identity.me() as AsyncGenerator<TrakEvent>) {
            if (ev.type === 'user_info') {
              user = {
                id: ev.userId,
                username: ev.username,
                displayName: ev.displayName,
                tenant: ev.tenant,
                roles: ev.roles,
              }
            }
          }
        } finally {
          authed.disconnect()
        }
      }

      saveAuth(token, refresh, user)
      setAuth({ token, refreshToken: refresh, user })

      // Replace connection
      conn()?.disconnect()
      setConn(connect(TRAK_URL, token))
    } finally {
      tmp.disconnect()
    }
  }

  // Recreate the store whenever the connection changes (login / logout / reconnect).
  const store = createMemo(() => {
    const c = conn()
    const s = c ? createScopeStore(c) : null
    // Expose for Playwright tests (so they can drive focal directly without
    // needing the target node to be visible in the current Sigma scope).
    if (typeof window !== 'undefined') {
      ;(window as unknown as { __trakStore?: unknown }).__trakStore = s
    }
    return s
  })

  const handleLogout = () => {
    conn()?.disconnect()
    setConn(null)
    clearAuth()
    setAuth({ token: null, refreshToken: null, user: null })
  }

  return (
    <div class="app">
      <Show when={bootError()}>
        <div class="banner error">{bootError()}</div>
      </Show>
      <Show
        when={auth().token && conn() && store()}
        fallback={<LoginForm onLogin={handleLogin} />}
      >
        <header class="app-header">
          <span class="brand">trak</span>
          <span class="user">{auth().user?.username ?? ''}</span>
          <button type="button" class="logout" onClick={handleLogout}>
            logout
          </button>
        </header>
        <ScopeView store={store()!} conn={conn()!} />
      </Show>
    </div>
  )
}
