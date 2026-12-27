import { defineConfig, devices } from "@playwright/test";

const url = "http://localhost:4173";

/** The tests open the built app, so they see the chunks and requests of a release. */
export default defineConfig({
  testDir: ".",
  // They have a server and a config of their own.
  testIgnore: "e2e/**",
  fullyParallel: true,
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
