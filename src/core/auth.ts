// JWT lifecycle + localStorage persistence.
//
// Pure TS — no framework imports. The browser's same-origin cookie store
// is also used so the WebSocket upgrade picks up the token automatically.

import type { UserInfo } from './types'

const TOKEN_KEY = 'trak.token'
const REFRESH_KEY = 'trak.refresh'
const USER_KEY = 'trak.user'
const COOKIE_NAME = 'access_token'

export interface AuthState {
  token: string | null
  refreshToken: string | null
  user: UserInfo | null
}

const EMPTY: AuthState = { token: null, refreshToken: null, user: null }

function safeStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function loadAuth(): AuthState {
  const ls = safeStorage()
  if (!ls) return { ...EMPTY }
  const token = ls.getItem(TOKEN_KEY)
  const refreshToken = ls.getItem(REFRESH_KEY)
  const userJson = ls.getItem(USER_KEY)
  let user: UserInfo | null = null
  if (userJson) {
    try {
      user = JSON.parse(userJson) as UserInfo
    } catch {
      user = null
    }
  }
  return { token, refreshToken, user }
}

export function saveAuth(token: string, refreshToken: string | null, user: UserInfo | null): void {
  const ls = safeStorage()
  if (!ls) return
  ls.setItem(TOKEN_KEY, token)
  if (refreshToken) ls.setItem(REFRESH_KEY, refreshToken)
  if (user) ls.setItem(USER_KEY, JSON.stringify(user))
  setAuthCookie(token)
}

export function clearAuth(): void {
  const ls = safeStorage()
  if (ls) {
    ls.removeItem(TOKEN_KEY)
    ls.removeItem(REFRESH_KEY)
    ls.removeItem(USER_KEY)
  }
  clearAuthCookie()
}

/** Set the same-origin cookie the WS upgrade will read. */
export function setAuthCookie(token: string): void {
  if (typeof document === 'undefined') return
  // Same-site cookie, expires in 7 days. Backend sets its own expiry server-side.
  const maxAge = 60 * 60 * 24 * 7
  document.cookie = `${COOKIE_NAME}=${token}; path=/; max-age=${maxAge}; SameSite=Lax`
}

export function clearAuthCookie(): void {
  if (typeof document === 'undefined') return
  document.cookie = `${COOKIE_NAME}=; path=/; max-age=0; SameSite=Lax`
}
