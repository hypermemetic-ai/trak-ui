// Thin wrapper over the generated Plexus client.
//
// One TrakConnection = one logical session. Auth rides the WS upgrade
// (cookie in browsers, header in Node), so changing the token requires a
// NEW socket — but not a new TrakConnection: the typed clients are built
// over a stable delegating RpcClient, and setToken() swaps the underlying
// PlexusRpcClient beneath it. Everything holding the connection (the
// workload store, the open side panel, a half-typed note) survives a
// re-login untouched. (Defect ae351b42-586a-40d9-b83f-d52a787b7234.)

import { PlexusRpcClient } from '../lib/trak/transport'
import type { RpcClient } from '../lib/trak/rpc'
import { createFacetClient, type FacetClient } from '../lib/trak/facet/client'
import { createIdentityClient, type IdentityClient } from '../lib/trak/identity/client'
import { createDiscussClient, type DiscussClient } from '../lib/trak/discuss/client'

export interface TrakConnection {
  facet: FacetClient
  identity: IdentityClient
  discuss: DiscussClient
  rpc: RpcClient
  url: string
  /** Swap the session token. Tears down the current socket and lazily
   *  reconnects on the next call (browser: make sure the access_token
   *  cookie is updated FIRST — the upgrade reads the cookie store).
   *  Returns true if the token actually changed. */
  setToken(token: string | null): boolean
  disconnect(): void
}

/**
 * Open a new trak connection. Pass `token` for an authenticated session.
 *
 * In the browser, also set the `access_token` cookie before connect — the
 * browser WebSocket API ignores custom headers, so the token argument is a
 * fallback used only on the Node side.
 */
export function connect(url: string, token?: string | null): TrakConnection {
  let currentToken: string | null = token ?? null
  let inner = new PlexusRpcClient({
    backend: 'trak',
    url,
    authToken: currentToken ?? undefined,
  })

  // Stable facade: the typed clients and every consumer hold THIS object,
  // so setToken() can replace `inner` without anyone reconnecting by hand.
  const rpc: RpcClient = {
    call: (method, params) => inner.call(method, params),
  }

  const facet = createFacetClient(rpc)
  const identity = createIdentityClient(rpc)
  const discuss = createDiscussClient(rpc)

  return {
    facet,
    identity,
    discuss,
    rpc,
    url,
    setToken(token: string | null): boolean {
      if (token === currentToken) return false
      currentToken = token
      inner.disconnect()
      inner = new PlexusRpcClient({
        backend: 'trak',
        url,
        authToken: currentToken ?? undefined,
      })
      return true
    },
    disconnect() {
      inner.disconnect()
    },
  }
}
