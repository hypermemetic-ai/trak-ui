import {
  createSignal,
  createMemo,
  createEffect,
  For,
  Show,
  Switch,
  Match,
  onMount,
  onCleanup,
} from 'solid-js'
import { connect, type TrakConnection } from './core/connection'
import {
  loadAuth,
  saveAuth,
  clearAuth,
  setAuthCookie,
  type AuthState,
} from './core/auth'
import {
  requestGrant,
  encodePasswordGrant,
  encodeRefreshGrant,
  shouldFallBackToLegacy,
  decodeJwtClaims,
  userFromClaims,
  type AuthMode,
} from './core/oidc'
import {
  createSessionStore,
  isAuthRequiredError,
  errorFromTrakEvent,
} from './core/session'
import { createWorkloadStore } from './core/workload-store'
import { createInboxStore } from './core/inbox-store'
import type { UserInfo } from './core/types'
import type { TrakEvent } from './lib/trak/refs/types'
import { LoginForm } from './components/LoginForm'
import { DagView } from './components/DagView'
import { DagPanel } from './components/DagPanel'
import { InboxView } from './components/InboxView'
import { DossierView } from './components/DossierView'
import { SearchPalette, recordRecentVisit } from './components/SearchPalette'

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
    mode: null,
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

  /** Acquire a session with login-time mode detection (UT-W3 cutover):
   *  (a) try the plexus-idp password grant first — on success the RS256
   *      token goes exactly where the trak token went (cookie + storage)
   *      and the mode is 'oidc';
   *  (b) only if the idp is UNREACHABLE (connection refused — the
   *      pre-cutover reality), fall back to trak's legacy identity.login;
   *  wrong credentials from EITHER path surface as today's inline error. */
  const acquireSession = async (
    username: string,
    password: string,
  ): Promise<{ token: string; refresh: string | null; user: UserInfo | null; mode: AuthMode }> => {
    const grant = await requestGrant(encodePasswordGrant(username, password))
    if (grant.kind === 'success') {
      setAuthCookie(grant.accessToken)
      // Pre-cutover trak rejects RS256, so identity.me can't supply the
      // header user — derive it from the token's claims instead.
      const user = userFromClaims(decodeJwtClaims(grant.accessToken), username)
      return { token: grant.accessToken, refresh: grant.refreshToken, user, mode: 'oidc' }
    }
    if (!shouldFallBackToLegacy(grant)) {
      // The idp answered and said no — authoritative, same UX as a trak
      // wrong-password today.
      throw new Error(grant.description || grant.error)
    }
    return { ...(await acquireLegacySession(username, password)), mode: 'legacy' }
  }

  /** Legacy path: identity.login over a throwaway unauthed connection,
   *  returning the full credential set (fetching user info separately if
   *  the login stream didn't include it). */
  const acquireLegacySession = async (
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
    const { token, refresh, user, mode } = await acquireSession(username, password)
    saveAuth(token, refresh, user, mode)
    setAuth({ token, refreshToken: refresh, user, mode })
    session.reset()
    refreshAttempted = false

    // Replace connection
    conn()?.disconnect()
    setConn(connect(TRAK_URL, token))
  }

  /** Banner re-login: swap the token UNDER the existing connection (the
   *  cookie is updated first, setToken cycles the socket), then replay the
   *  parked gestures. The store and all panel state — including a typed
   *  note — survive untouched. */
  const handleRelogin = async (username: string, password: string): Promise<void> => {
    const { token, refresh, user, mode } = await acquireSession(username, password)
    saveAuth(token, refresh, user, mode)
    setAuth({ token, refreshToken: refresh, user, mode })
    refreshAttempted = false
    conn()?.setToken(token)
    await session.restored()
  }

  // ── Refresh-first expiry handling (UT-W3) ─────────────────────────────
  // When an authed call bounces and the session is OIDC-mode with a stored
  // refresh_token, silently try the refresh grant BEFORE prompting; the
  // banner's login form only appears once the refresh fails. One attempt
  // per expiry episode: pre-cutover trak rejects RS256 outright, so an
  // unguarded refresh→replay→bounce cycle would loop forever.
  const [refreshing, setRefreshing] = createSignal(false)
  let refreshAttempted = false
  createEffect(() => {
    if (!session.expired()) return
    const a = auth()
    if (a.mode !== 'oidc' || !a.refreshToken || refreshAttempted || refreshing()) return
    refreshAttempted = true
    setRefreshing(true)
    void (async () => {
      try {
        const grant = await requestGrant(encodeRefreshGrant(a.refreshToken!))
        if (grant.kind !== 'success') return // banner stays up → prompt
        setAuthCookie(grant.accessToken)
        const user = a.user ?? userFromClaims(decodeJwtClaims(grant.accessToken), '')
        saveAuth(grant.accessToken, grant.refreshToken, user, 'oidc')
        setAuth({ token: grant.accessToken, refreshToken: grant.refreshToken, user, mode: 'oidc' })
        conn()?.setToken(grant.accessToken)
        await session.restored()
        // Replay stayed clean → session is healthy again; re-arm the
        // silent path for the next expiry. A re-bounce leaves the guard
        // set so the banner prompts instead of looping.
        if (!session.expired()) refreshAttempted = false
      } finally {
        setRefreshing(false)
      }
    })()
  })

  // Recreate the store whenever the connection changes (login / logout /
  // reconnect). Exposed as window.__trakStore (+ conn/session/inbox) for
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

  // The approval inbox hangs off the SAME connection + session store the
  // DAG uses (no duplicate sockets, approves route through the shared
  // session interceptor). Approves feed facet_updated back into the DAG
  // store so a node flips pending -> ready in place; grouping splits one
  // level below the Workload root (epic-level groups).
  const inbox = createMemo(() => {
    const c = conn()
    const s = store()
    const i =
      c && s
        ? createInboxStore(c, session, {
            onFacetUpdated: s.applyFacet,
            splitRootId: s.rootId,
            titleOf: (fid) => s.node(fid)?.title,
            // Dependency-first ordering inside inbox groups (TE-6) rides on
            // the edge list the DAG store already loads.
            edges: s.edges,
          })
        : null
    if (typeof window !== 'undefined') {
      ;(window as unknown as Record<string, unknown>).__trakInbox = i
    }
    return i
  })

  // ── Global search (TE-14): Cmd/Ctrl-K palette + the header control ──────
  const [searchOpen, setSearchOpen] = createSignal(false)
  onMount(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        if (store()) setSearchOpen((v) => !v)
      }
    }
    window.addEventListener('keydown', onKey)
    onCleanup(() => window.removeEventListener('keydown', onKey))
  })

  // Recents for the palette's empty-query view: every dossier visit records
  // a {id, title} snapshot (the root's own dossier included).
  createEffect(() => {
    const s = store()
    if (!s || s.view() !== 'dossier') return
    const id = s.doc() ?? s.rootId()
    if (!id) return
    recordRecentVisit(id, s.node(id)?.title ?? '')
  })

  const handleLogout = () => {
    conn()?.disconnect()
    setConn(null)
    clearAuth()
    session.reset()
    refreshAttempted = false
    setAuth({ token: null, refreshToken: null, user: null, mode: null })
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
            <Show
              when={!refreshing()}
              fallback={<span class="session-expired-msg">Session expired — renewing…</span>}
            >
              <span class="session-expired-msg">Session expired — sign in again</span>
              <Show when={session.pendingCount() > 0}>
                <span class="session-expired-pending">
                  {session.pendingCount()} pending action
                  {session.pendingCount() === 1 ? '' : 's'} will retry after sign-in
                </span>
              </Show>
              <LoginForm compact onLogin={handleRelogin} />
            </Show>
          </div>
        </Show>
        <header class="app-header">
          <span class="brand">trak · workload</span>
          {/* Three destinations: the Workload dossier (TE-8, primary), the
              execution-DAG canvas, and the approval inbox. The badge is the
              live pending count (loads right after login, before the inbox
              is ever opened). */}
          <nav class="app-nav">
            <button
              type="button"
              class={`app-nav-link ${store()!.view() === 'dossier' ? 'active' : ''}`}
              onClick={() => store()!.openDossier(null)}
            >
              Workload
            </button>
            <button
              type="button"
              class={`app-nav-link ${store()!.view() === 'dag' ? 'active' : ''}`}
              onClick={() => store()!.setView('dag')}
            >
              DAG
            </button>
            <button
              type="button"
              class={`app-nav-link ${store()!.view() === 'inbox' ? 'active' : ''}`}
              onClick={() => store()!.setView('inbox')}
            >
              Inbox
              <Show when={(inbox()?.pendingCount() ?? 0) > 0}>
                <span class="app-nav-badge">{inbox()!.pendingCount()}</span>
              </Show>
              {/* Urgent suffix (TE-5): "486 · 3 urgent". A separate element
                  so the plain count badge keeps its contract. */}
              <Show when={(inbox()?.urgentCount() ?? 0) > 0}>
                <span class="app-nav-urgent-badge">
                  · {inbox()!.urgentCount()} urgent
                </span>
              </Show>
            </button>
          </nav>
          {/* TE-14: the visible search control — same palette as Cmd/Ctrl-K. */}
          <button
            type="button"
            class="search-trigger"
            title="search every facet (⌘K / Ctrl-K)"
            onClick={() => setSearchOpen(true)}
          >
            ⌕ search
            <kbd>⌘K</kbd>
          </button>
          <Show when={store()!.view() === 'dag' || store()!.view() === 'dossier'}>
            <button
              type="button"
              class="dag-refresh"
              title="reload the loaded trees"
              disabled={store()!.loading()}
              onClick={() => void store()!.refresh()}
            >
              {store()!.loading() ? 'refreshing…' : '↻ refresh'}
            </button>
          </Show>
          <Show when={store()!.view() === 'dag'}>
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
          {/* Click-hidden dependency edges: count chip + restore-all, with a
              per-edge unhide dropdown. Persisted via ?hid=. */}
          <Show when={store()!.hiddenEdges().length > 0}>
            <span class="dag-hidden-chip">
              <details class="dag-hidden-details">
                <summary>
                  {store()!.hiddenEdges().length} edge
                  {store()!.hiddenEdges().length === 1 ? '' : 's'} hidden
                </summary>
                <div class="dag-hidden-menu">
                  <For each={store()!.hiddenEdges()}>
                    {(key) => {
                      const [up, down] = key.split('->')
                      const title = (id?: string): string =>
                        (id && store()!.node(id)?.title) || id || '?'
                      return (
                        <button
                          type="button"
                          class="dag-hidden-item"
                          title="unhide this edge"
                          onClick={() => store()!.unhideEdge(key)}
                        >
                          {title(up).slice(0, 24)} → {title(down).slice(0, 24)}
                        </button>
                      )
                    }}
                  </For>
                </div>
              </details>
              <span class="dag-hidden-sep">·</span>
              <button
                type="button"
                class="dag-hidden-restore"
                onClick={() => store()!.restoreHiddenEdges()}
              >
                restore
              </button>
            </span>
          </Show>
          </Show>
          {/* Subtle cutover observability: hover shows which path issued
              the session token (UT-W3). */}
          <span
            class="user"
            data-auth-mode={auth().mode ?? 'legacy'}
            title={`auth: ${auth().mode ?? 'legacy'}`}
          >
            {auth().user?.username ?? ''}
          </span>
          <button type="button" class="logout" onClick={handleLogout}>
            logout
          </button>
        </header>
        <Show when={searchOpen()}>
          <SearchPalette
            store={store()!}
            conn={conn()!}
            onClose={() => setSearchOpen(false)}
          />
        </Show>
        <Switch>
          <Match when={store()!.view() === 'dag'}>
            <main class="dag-main">
              <DagView store={store()!} />
              <DagPanel store={store()!} conn={conn()!} inbox={inbox() ?? undefined} />
            </main>
          </Match>
          <Match when={store()!.view() === 'inbox'}>
            <main class="inbox-main">
              <InboxView inbox={inbox()!} store={store()!} conn={conn()!} />
            </main>
          </Match>
          <Match when={store()!.view() === 'dossier'}>
            <main class="dossier-main-wrap">
              <DossierView store={store()!} conn={conn()!} inbox={inbox() ?? undefined} />
            </main>
          </Match>
        </Switch>
      </Show>
    </div>
  )
}
