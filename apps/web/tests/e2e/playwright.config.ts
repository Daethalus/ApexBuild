import { availableParallelism } from "node:os";

import { defineConfig, devices } from "@playwright/test";

/**
 * The built app against the built server, its worker and real runner processes
 * (`server.ts`). Each Playwright worker has a server of its own.
 */
export default defineConfig({
  testDir: ".",
  outputDir: "../../test-results/e2e",
  fullyParallel: true,
  // Each has a server, a browser and up to four runners. A runner needs a second
  // of CPU to start: with more of them than cores it takes ten or more. Unlike
  // Playwright's own default, this counts the CPUs a container may use.
  workers: process.env.CI ? 2 : Math.min(6, Math.max(1, Math.floor(availableParallelism() / 2))),
  forbidOnly: !!process.env.CI,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  use: {
    ...devices["Desktop Chrome"],
    colorScheme: "dark",
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
