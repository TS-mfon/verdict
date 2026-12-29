import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  // The discovery landing loads charts and the market index compiles dynamic
  // routes on first hit. Serial execution keeps the dev server responsive on
  // CI-sized machines; the suite is a release gate, not a throughput benchmark.
  fullyParallel: false,
  workers: 1,
  expect: { timeout: 10_000 },
  use: { baseURL: "http://127.0.0.1:3121", trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npm run dev -- --hostname 127.0.0.1 --port 3121",
    url: "http://127.0.0.1:3121",
    timeout: 60_000,
    reuseExistingServer: !process.env.CI,
    env: { NEXT_TELEMETRY_DISABLED: "1", APP_DB_PATH: ":memory:" },
  },
});
