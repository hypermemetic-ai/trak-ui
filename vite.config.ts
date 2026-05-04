import { defineConfig } from 'vite'
import solid from 'vite-plugin-solid'
import path from 'node:path'

export default defineConfig({
  plugins: [solid()],
  server: {
    port: 3000,
    // Proxy WebSocket to trak server so it shares the page origin —
    // browser only sends cookies (auth) on same-origin connections.
    proxy: {
      '/trak': {
        target: 'ws://127.0.0.1:44107',
        ws: true,
        rewrite: (p) => p.replace(/^\/trak/, ''),
      },
    },
  },
  resolve: {
    alias: {
      '@core': path.resolve(__dirname, 'src/core'),
      '@canvas': path.resolve(__dirname, 'src/canvas'),
      '@trak': path.resolve(__dirname, 'src/lib/trak'),
      // The generated transport imports the Node `ws` package; in the browser
      // we shim it to the global WebSocket constructor.
      ws: path.resolve(__dirname, 'src/lib/ws-browser-shim.ts'),
    },
  },
})
