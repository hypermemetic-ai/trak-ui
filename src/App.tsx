import { createSignal, createMemo, Show, onMount, onCleanup } from 'solid-js'
import { connect, type TrakConnection } from './core/connection'
import {
  loadAuth,
  saveAuth,
  clearAuth,
  setAuthCookie,
  type AuthState,
} from './core/auth'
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

  // Recreate the store whenever the connection changes (login / logout /
  // reconnect). Exposed as window.__trakStore for Playwright, so tests can
  // drive selection/expansion directly.
  const store = createMemo(() => {
    const c = conn()
    const s = c ? createWorkloadStore(c) : null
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
