import { defineConfig, devices } from "@playwright/test";

// Static demo: no React, no Vite, no build step. Playwright serves the
// demo-ui folder itself with the zero-dependency e2e/serve-demo.mjs.
export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  expect: { timeout: 5_000 },
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: process.env.DEMO_BASE_URL ?? "http://127.0.0.1:4173",
    trace: "on-first-retry",
    launchOptions: {
      // Local loopback must never route through an inherited proxy.
      // A remote DEMO_BASE_URL may legitimately need that proxy.
      args: process.env.DEMO_BASE_URL ? [] : ["--no-proxy-server"],
      // Optional: point at a system/sandboxed Chromium instead of the
      // Playwright-downloaded one (npx playwright install chromium).
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
        : {}),
    },
  },
  projects: [
    {
      name: "chromium-desktop",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } },
    },
  ],
  webServer: process.env.DEMO_BASE_URL
    ? undefined
    : {
        command: "node e2e/serve-demo.mjs",
        // Works from repo root too: playwright test -c demo-ui/playwright.config.ts
        // (__dirname, not import.meta.dirname: Playwright loads this
        // config as CommonJS since demo-ui/package.json has no
        // "type": "module", and import.meta throws there.)
        cwd: __dirname,
        // Pin host/port so shell env can never desync server and baseURL.
        env: { DEMO_HOST: "127.0.0.1", DEMO_PORT: "4173" },
        url: "http://127.0.0.1:4173",
        reuseExistingServer: !process.env.CI,
        timeout: 60_000,
      },
});
