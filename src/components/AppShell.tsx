import { Show, type JSX } from 'solid-js'
import type { Dest } from '@core/scope-store'

export interface AppShellProps {
  dest: Dest
  /** Live pending-approval queue size — badge on the Inbox entry. */
  inboxCount: number
  username: string
  onNavigate: (dest: Dest) => void
  onLogout: () => void
  children: JSX.Element
}

/**
 * The one persistent header on every authed page. Two destinations — Inbox
 * (the daily driver) and Browse (everything else, via lenses) — plus the
 * user chip. Nothing else is global chrome.
 */
export function AppShell(props: AppShellProps) {
  return (
    <>
      <header class="app-header">
        <span class="brand">trak</span>
        <nav class="shell-nav">
          <button
            type="button"
            class={`shell-tab ${props.dest === 'inbox' ? 'active' : ''}`}
            onClick={() => props.onNavigate('inbox')}
          >
            inbox
            <Show when={props.inboxCount > 0}>
              <span class="tab-badge">{props.inboxCount}</span>
            </Show>
          </button>
          <button
            type="button"
            class={`shell-tab ${props.dest === 'browse' ? 'active' : ''}`}
            onClick={() => props.onNavigate('browse')}
          >
            browse
          </button>
        </nav>
        <span class="user">{props.username}</span>
        <button type="button" class="logout" onClick={props.onLogout}>
          logout
        </button>
      </header>
      {props.children}
    </>
  )
}
