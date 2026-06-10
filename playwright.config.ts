import { defineConfig } from '@playwright/test'

// Vite is assumed to already be running on :3300 (this worktree's dev port —
// see vite.config.ts). We don't auto-start it because the trak server +
// codegen pipeline lives outside vite. NOTE: :3000 belongs to the
// nav-consolidation worktree's live server; never point the suite there.
export default defineConfig({
  testDir: './tests',
  // Only pick up Playwright spec files. Unit tests live in *.test.ts and run
  // under bun (which knows about bun:test imports Playwright cannot resolve).
  testMatch: /.*\.spec\.ts$/,
  timeout: 90_000,
  use: {
    // Override with PW_BASE_URL to test a vite instance on another port.
    baseURL: process.env.PW_BASE_URL ?? 'http://localhost:3300',
    viewport: { width: 1600, height: 1000 },
  },
  reporter: [['list']],
})
