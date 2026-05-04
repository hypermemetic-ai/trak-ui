// Browser shim for the Node `ws` package.
//
// The synapse-cc-generated transport imports `ws` (Node WebSocket). In a
// browser bundle vite aliases `ws` -> this file so the global `WebSocket`
// is used instead. Only the constructor + the constants the transport reads
// are needed.

const W = (globalThis as any).WebSocket as typeof WebSocket
export default W
export { W as WebSocket }
