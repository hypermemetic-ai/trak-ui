// Browser shim for the Node `ws` package.
//
// The synapse-cc-generated transport imports `ws` (Node WebSocket). In a
// browser bundle vite aliases `ws` -> this file so the global `WebSocket`
// is used instead.
//
// The generated transport calls `new WebSocket(url, { headers: {...} })`
// to attach a Cookie header on Node. Browsers don't allow custom headers
// on WS upgrade — the second arg is `protocols` (string|string[]) and
// passing an object throws "An invalid or illegal string was specified".
//
// We wrap the native WebSocket constructor to discard non-string second
// args (the auth cookie is set via document.cookie before connect, which
// the browser sends automatically on same-origin upgrades).

const NativeWS = (globalThis as any).WebSocket as typeof WebSocket

class WrappedWS extends NativeWS {
  constructor(url: string | URL, protocols?: string | string[] | unknown) {
    // If protocols is an object (e.g. { headers: ... } from the Node-targeted
    // generated code), drop it. Only forward valid string/string[] values.
    if (typeof protocols === 'string' || Array.isArray(protocols)) {
      super(url, protocols as string | string[])
    } else {
      super(url)
    }
  }
}

// Static constants (CONNECTING / OPEN / CLOSING / CLOSED) are inherited
// from the native WebSocket via the extends — and they're read-only on
// the native class, so we can't reassign them anyway.

export default WrappedWS
export { WrappedWS as WebSocket }
