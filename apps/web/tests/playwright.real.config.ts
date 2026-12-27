import { defineConfig, devices } from "@playwright/test";

/**
 * Tests of the built app on a real server, which each test starts itself.
 * Build first (`npm run build` in the repository's root), then
 * `npm run test:real -w @apex/web`.
 */
export default defineConfig({
  testDir: ".",
  testMatch: "*.real.ts",
  timeout: 90_000,
  use: {
    ...devices["Desktop Chrome"],
    colorScheme: "dark",
    viewport: { width: 1440, height: 900 },
    permissions: ["clipboard-read", "clipboard-write"],
  },
});
