import { availableParallelism } from "node:os";

import { defineConfig, devices } from "@playwright/test";

const url = "http://localhost:4173";

/** The tests open the built app, so they see the chunks and requests of a release. */
export default defineConfig({
  testDir: ".",
  // They have a server and a config of their own.
  testIgnore: "e2e/**",
  fullyParallel: true,
  // Playwright's default, but of the CPUs a container may use, not the machine's.
  workers: Math.max(1, Math.floor(availableParallelism() / 2)),
  timeout: 30_000,
  use: {
    ...devices["Desktop Chrome"],
    baseURL: url,
    colorScheme: "dark",
    viewport: { width: 1440, height: 900 },
  },
  webServer: {
    command: "npm run build && npx vite preview --config tests/vite.mock.config.ts",
    cwd: new URL("..", import.meta.url).pathname,
    url,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
