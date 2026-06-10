// Thin wrapper over the generated Plexus client.
//
// One TrakConnection = one underlying WebSocket. Auth is per-connection
// (cookie on WS upgrade in Node, document.cookie in browser), so changing
// the token requires recreating the connection — see setToken().

import { PlexusRpcClient } from '../lib/trak/transport'
import { createFacetClient, type FacetClient } from '../lib/trak/facet/client'
import { createIdentityClient, type IdentityClient } from '../lib/trak/identity/client'
import { createDiscussClient, type DiscussClient } from '../lib/trak/discuss/client'

export interface TrakConnection {
  facet: FacetClient
  identity: IdentityClient
  discuss: DiscussClient
  rpc: PlexusRpcClient
  url: string
  /** Returns true if the token actually changed and the caller should reconnect. */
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
  let rpc = new PlexusRpcClient({
    backend: 'trak',
    url,
    authToken: currentToken ?? undefined,
  })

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
      return true
    },
    disconnect() {
      rpc.disconnect()
    },
  }
}
