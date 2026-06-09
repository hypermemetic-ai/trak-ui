import { defineConfig } from '@playwright/test'

// Vite is assumed to already be running on :3000 (see /tmp/trak-ui.log).
// We don't auto-start it, because the trak server + codegen pipeline lives
// outside of vite and rebuilding both for each test run would be slow.
export default defineConfig({
  testDir: './tests',
  // Only pick up Playwright spec files. Unit tests live in *.test.ts and run
  // under bun (which knows about bun:test imports Playwright cannot resolve).
  testMatch: /.*\.spec\.ts$/,
  // The single big screenshot test does ~30 captures including treemap loads
  // (~900 nodes via individual facet.list calls) and a flow BFS. 90s gives
  // plenty of headroom.
  timeout: 90_000,
  use: {
    // Override with PW_BASE_URL to test a vite instance on another port
    // (e.g. a stacked-worktree dev server on :3100).
    baseURL: process.env.PW_BASE_URL ?? 'http://localhost:3000',
    viewport: { width: 1600, height: 1000 },
  },
  reporter: [['list']],
})
